// MCP server: lets AI assistants (Claude Code, Cursor, ...) publish, change and delete sites.
// Stateless Streamable HTTP at POST {BASE_PATH}/mcp, authenticated with a credit code.
// Everything that touches sites or credits is passed in from server.js, so web uploads and MCP share the same rules.
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const { McpServer, createMcpHandler } = require('@modelcontextprotocol/server');
const { toNodeHandler } = require('@modelcontextprotocol/node');
const { version } = require('./package.json');

const MAX_INLINE_BODY_MB = 10; // JSON request with file contents; larger sites go through an upload link
const UPLOAD_LINK_TTL = 15 * 60 * 1000;

const INSTRUCTIONS = [
  'Publishes static websites on HostMyPage, changes them and deletes them again.',
  'Published sites are public: anyone with the link can open them. Each publish uses one upload credit; changing and deleting are free, deleting does not refund the credit.',
  'For files that already exist on disk, for images and for anything larger than a few small text files, use create_upload_link. Use publish_website for content you have just written.',
  'To change a published site, use update_website (or create_upload_link with site). The URL and the expiry date stay the same. Do not publish a new site for a change.',
  'After publishing, always give the user the site URL, the expiry date and the private manage link (to replace or delete the site in the browser).',
].join('\n');

function bearerOrHeaderCode(req) {
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  return req.headers['x-credit-code'] || (bearer ? bearer[1] : '');
}

// Accepts a slug, a site URL or a private manage or delete link
function parseSiteReference(value) {
  const text = value.trim();
  const privateLink = /\/(?:manage|delete)\/([0-9a-f]{8})\/([0-9a-f]{64})\/?$/.exec(text);
  if (privateLink) return { slug: privateLink[1], token: privateLink[2] };
  const slug = /^(?:https?:\/\/[^/]+\/(?:.*\/)?)?([0-9a-f]{8})(?:\/(?:index\.html)?)?$/.exec(text);
  return slug ? { slug: slug[1] } : null;
}

function mountMcp(app, deps) {
  const {
    basePath, upload, uploadLimiter, maxFiles,
    normalizeCreditCode, isOwnerCode, getCredits,
    publishFiles, publishUpload, updateFiles, updateUpload, listSitesByCode, mayManageSite, removeSite, publicBaseUrl,
  } = deps;

  // One-time upload links (in memory, they only live for minutes): ticket -> { code, expiresAt, slug? } (slug: replaces that site)
  const uploadLinks = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [ticket, link] of uploadLinks) {
      if (link.expiresAt < now) uploadLinks.delete(ticket);
    }
  }, 60 * 1000).unref();

  const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
  const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

  // Expected errors (PublishError has a status) are shown to the model, anything else is only logged
  const guarded = (handler) => async (args) => {
    try {
      return ok(await handler(args || {}));
    } catch (err) {
      if (err.status) return fail(err.message);
      console.error('[mcp] tool failed:', err);
      return fail('Something went wrong on the server. Please try again.');
    }
  };
  const userError = (message) => Object.assign(new Error(message), { status: 400 });

  const filesSchema = z.array(z.object({
    path: z.string().min(1).max(255).describe('Relative path with forward slashes, e.g. "index.html" or "css/style.css"'),
    content: z.string().describe('File content, as text or base64'),
    encoding: z.enum(['utf8', 'base64']).default('utf8').describe('Use base64 for binary files such as images'),
  })).min(1).max(maxFiles);
  const toBuffers = (files) => files.map(f => ({ path: f.path, data: Buffer.from(f.content, f.encoding) }));
  const siteSchema = z.string().min(1).max(500).describe('Site URL, 8-character site ID, or private manage or delete link');

  // Returns the slug of a site that this client may change or delete
  function ownSite(site, code) {
    const ref = parseSiteReference(site);
    if (!ref) throw userError('That is neither a site URL, nor a site ID, nor a private link.');
    if (!mayManageSite(ref, code)) {
      throw userError('No such site belongs to this credit code, or it is already gone. A site uploaded on the web page can only be managed with its private link.');
    }
    return ref.slug;
  }

  function buildServer({ authInfo }) {
    const code = authInfo.token;
    const req = authInfo.extra.req;
    const server = new McpServer({ name: 'hostmypage', version }, { instructions: INSTRUCTIONS });

    server.registerTool('publish_website', {
      title: 'Publish website',
      description: 'Publish a static website from file contents and get its public URL plus a private link to manage it. '
        + 'Uses one upload credit. Pass either html (a single page) or files (several files, with index.html at the root). '
        + 'Server-side code such as PHP is not supported. For existing local files or more than ' + MAX_INLINE_BODY_MB + ' MB use create_upload_link.',
      inputSchema: z.object({
        html: z.string().min(1).optional().describe('Complete HTML of a single-page site'),
        files: filesSchema.optional().describe('All files of the site. Must include "index.html"'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, guarded(({ html, files }) => {
      if (Boolean(html) === Boolean(files)) throw userError('Pass either html or files, not both and not neither.');
      const list = files || [{ path: 'index.html', content: html, encoding: 'utf8' }];
      return publishFiles(req, code, toBuffers(list));
    }));

    server.registerTool('update_website', {
      title: 'Update website',
      description: 'Change a published website under the same URL. Free, and the expiry date stays the same. '
        + 'By default only the files you send are added or overwritten and all other files stay. The previous version cannot be restored. '
        + 'Read the current content from the site URL first if you do not know it. '
        + 'Works for sites published through MCP with this credit code, and for any other site with its private manage link. '
        + 'To replace a site with an existing local HTML or ZIP file use create_upload_link with site.',
      inputSchema: z.object({
        site: siteSchema,
        files: filesSchema.optional().describe('Files to add or overwrite, with their complete new content'),
        delete_paths: z.array(z.string().min(1).max(255)).max(maxFiles).optional().describe('Files or folders to remove from the site'),
        replace_all: z.boolean().default(false).describe('Remove every file that is not in files. files must then include "index.html"'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    }, guarded(({ site, files = [], delete_paths: deletePaths = [], replace_all: replaceAll }) => {
      if (!files.length && !deletePaths.length) throw userError('Pass files, delete_paths or both.');
      if (replaceAll && deletePaths.length) throw userError('delete_paths is not needed with replace_all.');
      return updateFiles(req, ownSite(site, code), { files: toBuffers(files), deletePaths, replaceAll });
    }));

    server.registerTool('create_upload_link', {
      title: 'Create upload link',
      description: 'Create a one-time link to publish an existing .html or .zip file (up to 50 MB) from disk with a single curl command, or to replace a published site with it, '
        + 'without sending its contents through the conversation. Valid for 15 minutes. A ZIP needs index.html at its root. '
        + 'A new site uses one upload credit when the upload succeeds, replacing is free. The response of the upload contains the site URL and the manage link.',
      inputSchema: z.object({
        site: siteSchema.optional().describe('Only to replace a published site: its URL, ID or private link. All its files are replaced, the URL stays'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, guarded(({ site }) => {
      const slug = site && ownSite(site, code);
      if (!slug && getCredits(code).remaining < 1) throw userError('No upload credits left. Buy more at ' + publicBaseUrl(req) + '/');
      const ticket = crypto.randomBytes(32).toString('hex');
      const expiresAt = Date.now() + UPLOAD_LINK_TTL;
      uploadLinks.set(ticket, { code, expiresAt, slug });
      const uploadUrl = publicBaseUrl(req) + '/mcp/upload/' + ticket;
      return {
        uploadUrl,
        expiresAt: new Date(expiresAt).toISOString(),
        howTo: [
          'For a folder, first create a ZIP outside of it: cd <folder> && zip -r <temp-dir>/site.zip . -x ".git/*" ".env*" "*.DS_Store"',
          'Make sure it contains no secrets or private files, everything in it becomes public.',
          'Then upload the ZIP or a single HTML file: curl -sS -F "site=@<file>" "' + uploadUrl + '"',
        ],
      };
    }));

    server.registerTool('list_websites', {
      title: 'List websites',
      description: 'List the websites published through MCP with this credit code that are still online. '
        + 'Sites uploaded on the web page are not included.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded(() => ({ websites: listSitesByCode(req, code) })));

    server.registerTool('delete_website', {
      title: 'Delete website',
      description: 'Permanently delete a published website. This cannot be undone and does not refund the credit. '
        + 'Works for sites published through MCP with this credit code, and for any other site with its private link.',
      inputSchema: z.object({
        site: siteSchema,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, guarded(({ site }) => {
      const slug = ownSite(site, code);
      removeSite(slug);
      console.log('MCP delete: slug ' + slug);
      return { deleted: true, slug };
    }));

    server.registerTool('get_credits', {
      title: 'Get remaining credits',
      description: 'Show how many uploads are left on this credit code.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded(() => getCredits(code)));

    return server;
  }

  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300, // one assistant session needs several requests before the first tool call
    skip: (req) => isOwnerCode(normalizeCreditCode(bearerOrHeaderCode(req))),
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
    keyGenerator: (req) => req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip,
    handler: (req, res) => rpcError(res, 429, 'Too many requests. Please try again later.'),
  });

  function rpcError(res, status, message) {
    res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
  }

  // Checked before the body is read. A code without credits left may still list, change and delete its sites.
  function requireCode(req, res, next) {
    const code = normalizeCreditCode(bearerOrHeaderCode(req));
    if (!code || !getCredits(code)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return rpcError(res, 401, 'Missing or unknown credit code. Send it as "Authorization: Bearer <code>" or "X-Credit-Code: <code>". Get one at ' + publicBaseUrl(req) + '/');
    }
    req.auth = { token: code, clientId: 'credit-code', scopes: [], extra: { req } };
    next();
  }

  const handler = toNodeHandler(createMcpHandler(buildServer, {
    onerror: (err) => console.warn('[mcp]', err.message),
  }));

  app.all(basePath + '/mcp', limiter, requireCode, express.json({ limit: MAX_INLINE_BODY_MB + 'mb' }),
    (req, res) => handler(req, res, req.method === 'POST' ? req.body : undefined));

  app.use(basePath + '/mcp', (err, req, res, next) => {
    if (req.path !== '/' && req.path !== '') return next(err);
    if (err.type === 'entity.too.large') {
      return rpcError(res, 413, 'Request larger than ' + MAX_INLINE_BODY_MB + ' MB. Use create_upload_link instead.');
    }
    rpcError(res, err.status || 500, err.status ? 'Invalid request body.' : 'Internal server error.');
  });

  // Takes the link out while its upload runs, so it can't be used twice in parallel. A failed upload puts it back.
  function claimUploadLink(req, res, next) {
    const { ticket } = req.params;
    const link = uploadLinks.get(ticket);
    if (!link || link.expiresAt < Date.now()) {
      return res.status(404).json({ success: false, error: 'This upload link is invalid, expired or already used.' });
    }
    uploadLinks.delete(ticket);
    res.on('close', () => {
      if (!res.writableFinished || res.statusCode >= 400) uploadLinks.set(ticket, link);
    });
    req.creditCode = link.code;
    req.updateSlug = link.slug;
    next();
  }

  app.post(basePath + '/mcp/upload/:ticket', uploadLimiter, claimUploadLink, upload.single('site'), (req, res) => {
    try {
      res.json({ success: true, ...(req.updateSlug ? updateUpload(req, req.updateSlug) : publishUpload(req, req.creditCode)) });
    } catch (err) {
      if (!err.status) console.error('[mcp] upload failed:', err);
      res.status(err.status || 400).json({ success: false, error: err.status ? err.message : 'Failed to process uploaded file.' });
    }
  });
}

module.exports = { mountMcp };
