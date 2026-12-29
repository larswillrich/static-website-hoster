// End-to-end test with SITES_HOST: uploaded sites on their own host, as in production.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client');

const ROOT = path.join(__dirname, '..');
const PORT = 34128;
const OWNER = 'ABCDEFGHJKLMNPQR';
const MAIN = 'host-my-page.com';
const SITES = 'sites.host-my-page.com';
let dir, child, call, slug;

// Like the reverse proxy: public host and scheme arrive in X-Forwarded-*. Redirects are not followed.
function get(host, url) {
  return new Promise((resolve, reject) => {
    http.get({ port: PORT, path: url, headers: { host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https' } }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostmypage-test-'));
  for (const f of ['server.js', 'mcp.js', 'manage-texts.js', 'package.json', 'public']) fs.cpSync(path.join(ROOT, f), path.join(dir, f), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  child = spawn(process.execPath, ['--preserve-symlinks', 'server.js'], {
    cwd: dir, stdio: ['ignore', 'ignore', 'inherit'],
    env: { PATH: process.env.PATH, PORT, OWNER_CREDIT_CODE: OWNER, SITES_HOST: SITES, NODE_ENV: 'production' },
  });
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    up = await get(MAIN, '/api/health').then((r) => r.status === 200, () => false);
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(up, 'server did not start');

  const client = new Client({ name: 'test', version: '1.0.0' });
  const headers = { Authorization: 'Bearer ' + OWNER, 'x-forwarded-host': MAIN, 'x-forwarded-proto': 'https' };
  await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost:' + PORT + '/mcp'), { requestInit: { headers } }));
  call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
});

after(() => {
  child?.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('publishing and listing return the address on the sites host', async () => {
  const site = await call('publish_website', { files: [{ path: 'index.html', content: '<h1>Hi</h1>' }, { path: 'sub/index.html', content: 'Sub' }] });
  slug = site.slug;
  assert.equal(site.url, `https://${SITES}/${slug}/`);
  assert.equal((await call('list_websites')).websites[0].url, site.url);
  assert.equal((await call('update_website', { site: slug, files: [{ path: 'a.txt', content: 'a' }] })).url, site.url);
  // Managing stays on the main domain
  assert.ok(site.manageUrl.startsWith(`https://${MAIN}/manage/`));
});

test('the sites host serves the site and nothing else', async () => {
  const page = await get(SITES, `/${slug}/`);
  assert.equal(page.status, 200);
  assert.match(page.body, /Hi/);
  assert.equal((await get(SITES, `/${slug}`)).headers.location, `/${slug}/`);
  assert.equal((await get(SITES, `/${slug}/sub/`)).body, 'Sub');
  for (const url of ['/', '/api/health', '/mcp', '/index.html', `/manage/${slug}/x`]) assert.equal((await get(SITES, url)).status, 404, url);
});

test('old links on the main domain redirect to the sites host', async () => {
  for (const host of [MAIN, 'de.' + MAIN]) {
    const res = await get(host, `/sites/${slug}/sub/?a=1`);
    assert.equal(res.status, 301);
    assert.equal(res.headers.location, `https://${SITES}/${slug}/sub/?a=1`);
  }
});

test('uploaded sites are kept out of search engines', async () => {
  assert.equal((await get(SITES, `/${slug}/`)).headers['x-robots-tag'], 'noindex');
  assert.equal((await get(MAIN, '/')).headers['x-robots-tag'], undefined);
});
