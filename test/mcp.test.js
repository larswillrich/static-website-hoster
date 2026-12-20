// End-to-end test of the MCP server. Runs a copy of the app in a temp directory, so uploads/ and data/ stay untouched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client');

const ROOT = path.join(__dirname, '..');
const PORT = 34127;
const BASE = 'http://localhost:' + PORT + '/app';
const OWNER = 'ABCDEFGHJKLMNPQR';
const BUYER = 'BBBBCCCCDDDDEEEE'; // 2 credits
const OTHER = 'CCCCDDDDEEEEFFFF';
let dir, child;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostmypage-test-'));
  for (const f of ['server.js', 'mcp.js', 'manage-texts.js', 'package.json', 'public']) fs.cpSync(path.join(ROOT, f), path.join(dir, f), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  fs.mkdirSync(path.join(dir, 'data'));
  const order = (code, remaining) => ({ paymentStatus: 'completed', code, remaining, updatedAt: new Date().toISOString() });
  fs.writeFileSync(path.join(dir, 'data/payments.json'), JSON.stringify({ orders: { a: order(BUYER, 2), b: order(OTHER, 5) } }));
  child = spawn(process.execPath, ['--preserve-symlinks', 'server.js'], {
    cwd: dir, stdio: ['ignore', 'ignore', 'inherit'],
    env: { PATH: process.env.PATH, PORT, BASE_PATH: '/app', OWNER_CREDIT_CODE: OWNER, NODE_ENV: 'production' },
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

after(() => {
  child?.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function connect(code, header = 'Authorization') {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const headers = { [header]: header === 'Authorization' ? 'Bearer ' + code : code };
  await client.connect(new StreamableHTTPClientTransport(new URL(BASE + '/mcp'), { requestInit: { headers } }));
  return async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    return result.isError ? { error: text } : JSON.parse(text);
  };
}

test('serves the landing page fully translated, with MCP in title, text and FAQ data', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf-8');
  const i18n = vm.runInNewContext('(' + /const i18n = (\{[\s\S]*?\n    \});/.exec(html)[1] + ')');
  const escape = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  for (const [lang, t] of Object.entries(i18n)) {
    assert.deepEqual(Object.keys(t).sort(), Object.keys(i18n.en).sort(), lang);
    const host = (lang === 'en' ? '' : lang + '.') + 'host-my-page.com';
    const page = await (await fetch(BASE + '/', { headers: { 'x-forwarded-host': host, 'x-forwarded-proto': 'https' } })).text();
    const markup = page.slice(page.indexOf('<body>'), page.indexOf('<script>', page.indexOf('<body>')));
    assert.ok(page.includes('<html lang="' + lang + '">'));
    assert.match(page, /<title>[^<]*MCP/);
    assert.match(markup, /<h1>[^<]*MCP/);
    for (const name of ['description', 'keywords', 'twitter:title', 'twitter:description']) {
      assert.match(page, new RegExp('<meta name="' + name + '" content="[^"]*MCP'), lang + ' ' + name);
    }
    for (const key of ['title', 'howItWorks', 'feat1Desc', 'uc1Desc', 'mcpHint', 'mcpTitle', 'mcpDesc', 'mcpStep3Desc', 'mcpNote', 'faq7Q', 'faq8A', 'faq9Q', 'faq9A']) {
      assert.ok(markup.includes('>' + (lang === 'en' ? t[key] : escape(t[key])) + '<'), lang + ' ' + key);
    }
    if (lang !== 'en') assert.ok(!markup.includes(i18n.en.mcpDesc) && !markup.includes(i18n.en.faq1A) && !markup.includes('We use cookies'));
    const data = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
    const faq = data.filter(d => d['@type'] === 'FAQPage');
    assert.equal(faq.length, 1);
    assert.equal(faq[0].mainEntity.length, 9);
    assert.equal(faq[0].mainEntity[6].name, t.faq7Q);
  }
});

test('rejects a missing or unknown code', async () => {
  for (const headers of [{}, { authorization: 'Bearer ZZZZZZZZZZZZZZZZ' }]) {
    const res = await fetch(BASE + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
    assert.equal(res.status, 401);
  }
});

test('answers the plain 2025 handshake too', async () => {
  const res = await fetch(BASE + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-credit-code': OWNER },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /hostmypage/);
});

test('publishes, lists and deletes, and uses credits only on success', async () => {
  const call = await connect(BUYER);
  const bad = await call('publish_website', { files: [{ path: '../x.html', content: 'x' }, { path: 'index.html', content: 'x' }] });
  assert.match(bad.error, /Invalid file path/);
  assert.match((await call('publish_website', { files: [{ path: 'a.html', content: 'x' }] })).error, /index\.html/);
  assert.match((await call('publish_website', { html: '<script>eval(atob("x"))</script>' })).error, /suspicious/);
  assert.match((await call('publish_website', {})).error, /either/);
  assert.equal((await call('get_credits')).remaining, 2);

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255]);
  const site = await call('publish_website', { files: [
    { path: 'index.html', content: '<h1>Grüezi</h1>' },
    { path: 'img/a.png', content: png.toString('base64'), encoding: 'base64' },
  ] });
  assert.equal(site.remaining, 1);
  assert.match(await (await fetch(site.url)).text(), /Grüezi/);
  assert.deepEqual(Buffer.from(await (await fetch(site.url + 'img/a.png')).arrayBuffer()), png);
  assert.deepEqual((await call('list_websites')).websites.map(w => w.slug), [site.slug]);

  const stranger = await connect(OTHER, 'X-Credit-Code');
  assert.deepEqual((await stranger('list_websites')).websites, []);
  assert.match((await stranger('delete_website', { site: site.url })).error, /No such site/);

  const second = await call('publish_website', { html: '<h1>2</h1>' });
  assert.equal(second.remaining, 0);
  assert.match((await call('publish_website', { html: 'x' })).error, /No upload credits/);
  assert.match((await call('create_upload_link')).error, /No upload credits/);

  // Without credits the code still manages its sites; the delete link works for everyone who has it
  assert.equal((await call('delete_website', { site: site.url })).deleted, true);
  assert.equal((await fetch(site.url)).status, 404);
  assert.equal((await stranger('delete_website', { site: second.deleteUrl })).deleted, true);
  assert.deepEqual((await call('list_websites')).websites, []);
});

test('publishes a ZIP through a one-time upload link', async () => {
  const call = await connect(OWNER);
  fs.mkdirSync(path.join(dir, 'site/css'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'site/index.html'), '<h1>zip</h1>');
  fs.writeFileSync(path.join(dir, 'site/css/a.css'), 'body{}');
  execFileSync('zip', ['-qr', '../site.zip', '.'], { cwd: path.join(dir, 'site') });
  const { uploadUrl } = await call('create_upload_link');
  const post = async (name, data) => {
    const form = new FormData();
    form.append('site', new Blob([data]), name);
    const res = await fetch(uploadUrl, { method: 'POST', body: form });
    return { status: res.status, ...await res.json() };
  };
  assert.equal((await post('site.zip', 'not a zip')).status, 400); // a failed upload keeps the link valid
  fs.symlinkSync('/etc/hosts', path.join(dir, 'site/link.html'));
  execFileSync('zip', ['-qry', '../symlink.zip', '.'], { cwd: path.join(dir, 'site') });
  assert.match((await post('site.zip', fs.readFileSync(path.join(dir, 'symlink.zip')))).error, /symbolic links/);
  const site = await post('site.zip', fs.readFileSync(path.join(dir, 'site.zip')));
  assert.equal(site.success, true, site.error);
  assert.equal(await (await fetch(site.url + 'css/a.css')).text(), 'body{}');
  assert.equal((await post('a.html', 'x')).status, 404);
  assert.equal((await call('delete_website', { site: site.slug })).deleted, true);
});

test('web uploads still work and stay out of the MCP list', async () => {
  const { token } = await (await fetch(BASE + '/api/csrf-token')).json();
  const form = new FormData();
  form.append('csrf_token', token);
  form.append('site', new Blob(['<h1>web</h1>'], { type: 'text/html' }), 'a.html');
  const site = await (await fetch(BASE + '/upload', { method: 'POST', headers: { 'X-Credit-Code': OWNER }, body: form })).json();
  assert.equal(site.success, true, site.error);
  const call = await connect(OWNER);
  assert.deepEqual((await call('list_websites')).websites, []);
  assert.match((await call('delete_website', { site: site.slug })).error, /private link/);
  assert.equal((await fetch(site.deleteUrl, { method: 'POST' })).status, 200);
  assert.equal((await fetch(site.url)).status, 404);
});

test('changes a site under the same URL, free of charge and without touching the expiry date', async () => {
  const call = await connect(OTHER);
  const stranger = await connect(BUYER);
  const text = async (url) => (await fetch(url)).text();
  const site = await call('publish_website', { files: [
    { path: 'index.html', content: 'v1' }, { path: 'a.css', content: 'a' }, { path: 'img/b.txt', content: 'b' },
  ] });
  const { remaining } = await call('get_credits');

  const changed = await call('update_website', { site: site.url, files: [{ path: 'index.html', content: 'v2' }], delete_paths: ['img'] });
  assert.equal(changed.url, site.url, changed.error);
  assert.equal(changed.expiresAt, site.expiresAt);
  assert.equal(await text(site.url), 'v2');
  assert.equal(await text(site.url + 'a.css'), 'a');
  assert.equal((await fetch(site.url + 'img/b.txt')).status, 404);

  // Rejected changes leave the live version alone
  for (const args of [
    { files: [{ path: 'index.html', content: '<script>eval(atob("x"))</script>' }] },
    { files: [{ path: '../x.html', content: 'x' }] },
    { files: [{ path: 'a.css/x', content: 'x' }] },
    { files: [{ path: 'b.html', content: 'x' }], replace_all: true },
    { delete_paths: ['index.html'] },
    { delete_paths: ['../' + site.slug] },
    { delete_paths: ['missing.html'] },
    {},
  ]) assert.ok((await call('update_website', { site: site.url, ...args })).error, JSON.stringify(args));
  assert.match((await stranger('update_website', { site: site.url, files: [{ path: 'index.html', content: 'x' }] })).error, /No such site/);
  assert.match((await stranger('create_upload_link', { site: site.url })).error, /No such site/);
  assert.equal(await text(site.url), 'v2');

  await call('update_website', { site: site.slug, files: [{ path: 'index.html', content: 'v3' }], replace_all: true });
  assert.equal((await fetch(site.url + 'a.css')).status, 404);

  const { uploadUrl } = await call('create_upload_link', { site: site.url });
  const form = new FormData();
  form.append('site', new Blob(['v4']), 'new.html');
  const uploaded = await (await fetch(uploadUrl, { method: 'POST', body: form })).json();
  assert.equal(uploaded.url, site.url, uploaded.error);
  assert.equal(await text(site.url), 'v4');

  assert.equal((await call('get_credits')).remaining, remaining);
  const [listed] = (await call('list_websites')).websites;
  assert.equal(listed.expiresAt, site.expiresAt);
  assert.ok(listed.updatedAt);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'uploads')).filter(n => n.startsWith('.')), []);
  assert.equal((await call('delete_website', { site: site.url })).deleted, true);
  assert.ok((await call('update_website', { site: site.url, files: [{ path: 'index.html', content: 'x' }] })).error);
});

test('changes a web upload on its private page', async () => {
  const { token } = await (await fetch(BASE + '/api/csrf-token')).json();
  const form = (content, name) => {
    const f = new FormData();
    f.append('csrf_token', token);
    f.append('site', new Blob([content]), name);
    return f;
  };
  const site = await (await fetch(BASE + '/upload', { method: 'POST', headers: { 'X-Credit-Code': OWNER }, body: form('old', 'a.html') })).json();
  const page = await (await fetch(site.manageUrl, { headers: { 'accept-language': 'de' } })).text();
  assert.match(page, /Inhalt ersetzen/);
  assert.ok(page.includes(site.url));
  const replace = (url, content, name) => fetch(url, { method: 'POST', body: form(content, name) });
  assert.equal((await replace(site.manageUrl.replace(/.$/, c => (c === '0' ? '1' : '0')), 'x', 'a.html')).status, 404);
  assert.equal((await replace(site.manageUrl, 'no zip', 'a.zip')).status, 400);
  assert.equal((await replace(site.manageUrl, 'x', 'a.exe')).status, 400);
  assert.equal(await (await fetch(site.url)).text(), 'old');
  assert.equal((await replace(site.manageUrl, 'new', 'a.html')).status, 200);
  assert.equal(await (await fetch(site.url)).text(), 'new');
  assert.equal((await fetch(site.deleteUrl, { method: 'POST' })).status, 200);
  assert.equal((await fetch(site.manageUrl)).status, 404);
});
