const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const vm = require('vm');
const rateLimit = require('express-rate-limit');
const Stripe = require('stripe');
const { mountMcp } = require('./mcp');
const MANAGE_TEXTS = require('./manage-texts');

const app = express();
app.enable('strict routing');
app.disable('x-powered-by');
const PORT = process.env.PORT || 3000;
const BASE_PATH = (process.env.BASE_PATH || '').replace(/\/+$/, ''); // e.g. "/staticwebsite"
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const ANALYTICS_DIR = path.join(__dirname, 'data', 'analytics');
const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB
const MAX_EXTRACTED_SIZE = 200 * 1024 * 1024; // 200 MB max extracted ZIP size
const MAX_ZIP_FILES = 500; // Max files in a ZIP archive
const SITE_MAX_AGE_DAYS = parseInt(process.env.SITE_MAX_AGE_DAYS) || 30; // Auto-expiry
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''; // Required for admin panel access
const REPORTS_DIR = path.join(__dirname, 'data', 'reports');
const SITES_META_DIR = path.join(__dirname, 'data', 'sites-meta'); // Delete token per site, never web-served
const RECAPTCHA_SECRET_KEY = process.env.RECAPTCHA_SECRET_KEY || '';
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, ''); // Optional origin for Stripe redirects, e.g. "http://localhost:3000"
const SITES_HOST = (process.env.SITES_HOST || '').toLowerCase(); // e.g. "sites.host-my-page.com": uploaded sites get their own origin
const PAYMENTS_FILE = path.join(__dirname, 'data', 'payments.json');

// --- Analytics logging (DSGVO-compliant, no cookies, hashed IPs) ---
for (const dir of [ANALYTICS_DIR, REPORTS_DIR, SITES_META_DIR, path.join(__dirname, 'data')]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// Daily rotating salt for IP hashing (not stored, regenerated daily)
let _analyticsSalt = crypto.randomBytes(32).toString('hex');
let _analyticsSaltDay = new Date().toISOString().slice(0, 10);

function getAnalyticsSalt() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== _analyticsSaltDay) {
    _analyticsSalt = crypto.randomBytes(32).toString('hex');
    _analyticsSaltDay = today;
  }
  return _analyticsSalt;
}

function hashIP(ip) {
  return crypto.createHash('sha256').update(ip + getAnalyticsSalt()).digest('hex').slice(0, 16);
}

function getClientIP(req) {
  return req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip || 'unknown';
}

function logAnalyticsEvent(type, data) {
  const today = new Date().toISOString().slice(0, 10);
  const logFile = path.join(ANALYTICS_DIR, `${today}.json`);
  const entry = { type, timestamp: new Date().toISOString(), ...data };
  try {
    let entries = [];
    if (fs.existsSync(logFile)) {
      entries = JSON.parse(fs.readFileSync(logFile, 'utf-8'));
    }
    entries.push(entry);
    fs.writeFileSync(logFile, JSON.stringify(entries));
  } catch (err) {
    console.error('Analytics log error:', err.message);
  }
}

function loadAnalyticsData(days = 30) {
  const results = [];
  const now = new Date();
  for (let i = 0; i < days; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().slice(0, 10);
    const logFile = path.join(ANALYTICS_DIR, `${dateStr}.json`);
    try {
      if (fs.existsSync(logFile)) {
        const entries = JSON.parse(fs.readFileSync(logFile, 'utf-8'));
        results.push(...entries);
      }
    } catch {}
  }
  return results;
}

// --- i18n / Subdomain SEO configuration ---
const BASE_DOMAIN = process.env.BASE_DOMAIN || 'host-my-page.com';
const SUPPORTED_LANGS = ['en', 'de', 'es', 'fr', 'ru', 'zh'];
const DEFAULT_LANG = 'en';

const LOCALE_MAP = {
  en: 'en_US', de: 'de_DE', es: 'es_ES', fr: 'fr_FR', ru: 'ru_RU', zh: 'zh_CN'
};

const SEO_META = {
  en: {
    title: 'HostMyPage — Instant Static Website Hosting, Now with MCP',
    description: 'Put your static website online in seconds: drop an HTML or ZIP file, or let your AI assistant publish it via MCP. Shareable link, no signup.',
    keywords: 'instant static website hosting, static website hosting without signup, host HTML file online, drag and drop website hosting, static site hosting, host static website, AI website hosting, portfolio hosting, landing page hosting, deploy static site, MCP server website hosting, publish website via MCP, Claude Code website hosting, Cursor deploy website'
  },
  de: {
    title: 'HostMyPage — Statisches Website-Hosting in Sekunden, auch per MCP',
    description: 'Bring deine statische Website in Sekunden online: HTML oder ZIP hochladen oder den KI-Assistenten per MCP veröffentlichen lassen. Ohne Anmeldung.',
    keywords: 'statische Website hosten, HTML-Datei online stellen, Website hochladen ohne Anmeldung, statisches Website-Hosting, KI-Website hosten, Website per MCP veröffentlichen, MCP-Server Website-Hosting, Claude Code Website veröffentlichen'
  },
  es: {
    title: 'HostMyPage — Alojamiento web estático al instante, también con MCP',
    description: 'Publica tu sitio web estático en segundos: sube un archivo HTML o ZIP, o deja que tu asistente de IA lo publique mediante MCP. Sin registro.',
    keywords: 'alojar sitio web estático, subir archivo HTML, alojamiento web sin registro, hosting estático, alojar web creada con IA, publicar sitio web con MCP, servidor MCP hosting web, Claude Code publicar web'
  },
  fr: {
    title: 'HostMyPage — Hébergement web statique instantané, aussi via MCP',
    description: 'Mettez votre site statique en ligne en quelques secondes : déposez un fichier HTML ou ZIP, ou laissez votre assistant IA le publier via MCP. Sans inscription.',
    keywords: 'héberger un site statique, mettre en ligne un fichier HTML, hébergement web sans inscription, hébergement statique, héberger un site créé par IA, publier un site via MCP, serveur MCP hébergement web, Claude Code publier un site'
  },
  ru: {
    title: 'HostMyPage — Мгновенный хостинг статических сайтов, теперь с MCP',
    description: 'Разместите статический сайт за секунды: загрузите HTML или ZIP либо поручите публикацию ИИ-ассистенту через MCP. Ссылка сразу, без регистрации.',
    keywords: 'хостинг статических сайтов, разместить HTML-файл, хостинг без регистрации, опубликовать сайт от ИИ, публикация сайта через MCP, MCP-сервер хостинг сайтов, Claude Code опубликовать сайт'
  },
  zh: {
    title: 'HostMyPage — 即时静态网站托管，支持 MCP',
    description: '几秒内让您的静态网站上线：上传 HTML 或 ZIP 文件，或让 AI 助手通过 MCP 自动发布。立即获得分享链接，无需注册。',
    keywords: '静态网站托管, 在线托管HTML文件, 免注册网站托管, AI网站托管, 通过MCP发布网站, MCP服务器网站托管, Claude Code 发布网站'
  }
};

// Pages to include in sitemap (path relative to domain root)
const SITEMAP_PAGES = [
  { path: '/', changefreq: 'weekly', priority: '1.0' },
  { path: '/blog/', changefreq: 'weekly', priority: '0.8' },
  { path: '/blog/publish-website-via-mcp', changefreq: 'monthly', priority: '0.8' },
  { path: '/blog/host-chatgpt-website', changefreq: 'monthly', priority: '0.7' },
  { path: '/blog/static-vs-dynamic-hosting', changefreq: 'monthly', priority: '0.7' },
  { path: '/blog/host-website-without-github', changefreq: 'monthly', priority: '0.7' },
];

// Cache index.html in memory
let indexHtmlTemplate = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf-8');
if (process.env.NODE_ENV !== 'production') {
  fs.watchFile(path.join(__dirname, 'public', 'index.html'), () => {
    try {
      indexHtmlTemplate = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf-8');
      console.log('index.html template reloaded');
    } catch {}
  });
}

// Crawlers should get each language subdomain's text without running JavaScript. The page's own i18n object
// is the single source: every text node that equals an English string is replaced with its translation,
// and the FAQ structured data is rebuilt from the same strings.
const I18N_HTML_KEYS = ['subtitle', 'uploadHint', 'cookieText', 'footerLine']; // contain markup, the page sets them as innerHTML
let localizedCache = { template: null, pages: {} };

function localizedTemplate(lang) {
  if (localizedCache.template !== indexHtmlTemplate) localizedCache = { template: indexHtmlTemplate, pages: {} };
  localizedCache.pages[lang] ??= localizeTemplate(indexHtmlTemplate, lang);
  return localizedCache.pages[lang];
}

function localizeTemplate(template, lang) {
  const source = /const i18n = (\{[\s\S]*?\n    \});/.exec(template);
  if (lang === DEFAULT_LANG || !source) return template;
  const bodyStart = template.indexOf('<body>');
  const scriptStart = template.indexOf('<script>', bodyStart);
  const i18n = vm.runInNewContext(`(${source[1]})`);
  const en = i18n[DEFAULT_LANG];
  const t = i18n[lang];

  const texts = new Map();
  for (const key of Object.keys(en)) {
    if (t[key] && !I18N_HTML_KEYS.includes(key)) texts.set(en[key], escapeHtml(t[key]));
  }
  let markup = template.slice(bodyStart, scriptStart);
  // First the strings with markup, because the second step would translate the link text inside them
  for (const key of I18N_HTML_KEYS) markup = markup.replace(`>${en[key]}<`, () => `>${t[key]}<`);
  markup = markup.replace(/>([^<>]+)(?=<)/g, (match, text) => texts.has(text) ? `>${texts.get(text)}` : match);

  const questions = [];
  for (let i = 1; t[`faq${i}Q`]; i++) {
    questions.push({ '@type': 'Question', name: t[`faq${i}Q`], acceptedAnswer: { '@type': 'Answer', text: t[`faq${i}A`] } });
  }
  const faq = JSON.stringify({ '@context': 'https://schema.org', '@type': 'FAQPage', inLanguage: lang, mainEntity: questions });
  const head = template.slice(0, bodyStart)
    .replace(/<script type="application\/ld\+json">\s*\{\s*"@context": "https:\/\/schema\.org",\s*"@type": "FAQPage"[\s\S]*?<\/script>/,
      () => `<script type="application/ld+json">${faq}</script>`);
  return head + markup + template.slice(scriptStart);
}

// Helper: build subdomain URL for a language
function langUrl(lang, pagePath, protocol) {
  const prefix = lang === DEFAULT_LANG ? '' : `${lang}.`;
  return `${protocol}://${prefix}${BASE_DOMAIN}${BASE_PATH}${pagePath}`;
}

// Helper: strip language subdomain from host to get main domain host
function getMainDomainHost(req) {
  const host = req.headers['x-forwarded-host'] || req.get('host');
  // Remove lang prefix if present (e.g. "de.host-my-page.com" -> "host-my-page.com")
  for (const lang of SUPPORTED_LANGS) {
    if (lang !== DEFAULT_LANG && host.startsWith(`${lang}.`)) {
      return host.slice(lang.length + 1);
    }
  }
  return host;
}

// Public scheme of the request. Behind a reverse proxy it comes from X-Forwarded-Proto. That value ends up
// in HTML and XML, so anything other than http or https is ignored.
function requestProtocol(req) {
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (forwarded === 'http' || forwarded === 'https') return forwarded;
  return req.protocol === 'http' ? 'http' : 'https';
}

// Uploaded sites run arbitrary JavaScript. On their own origin (SITES_HOST) that JavaScript can't read
// the main site's localStorage (credit codes) or call its API as a same-origin page.
const SITES_HOSTNAME = SITES_HOST.split(':')[0];

if (!SITES_HOST) {
  console.warn("SITES_HOST is not set: uploaded sites share the main site's origin, so their scripts can read visitors' credit codes.");
}

function isSitesHost(req) {
  const host = (req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim().split(':')[0].toLowerCase();
  return Boolean(SITES_HOSTNAME) && host === SITES_HOSTNAME;
}

function siteUrl(req, slug) {
  const protocol = requestProtocol(req);
  if (SITES_HOST) return `${protocol}://${SITES_HOST}/${slug}/`;
  // Always the main domain, not a language subdomain
  return `${protocol}://${getMainDomainHost(req)}${BASE_PATH}/sites/${slug}/`;
}

// Recursive directory size calculation
function getDirectorySize(dirPath) {
  let totalSize = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      totalSize += getDirectorySize(fullPath);
    } else {
      totalSize += fs.statSync(fullPath).size;
    }
  }
  return totalSize;
}

// Ensure uploads directory exists
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Security & SEO headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // CSP for the main landing page (not user-hosted sites)
  if (!isSitesHost(req) && !req.path.startsWith(`${BASE_PATH}/sites/`)) {
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline' https://www.google.com https://www.gstatic.com https://www.googletagmanager.com https://cdn.jsdelivr.net; " +
      "style-src 'self' 'unsafe-inline'; img-src 'self' data: https://www.googletagmanager.com; " +
      "frame-src https://www.google.com; connect-src 'self' https://www.google-analytics.com https://www.googletagmanager.com; font-src 'self';"
    );
  }
  next();
});

// Uploaded sites: sandbox headers and pageview logging
function hostedSiteHeaders(req, res, next) {
  // Sandbox user-hosted content: restrict capabilities to prevent cross-origin attacks
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none';");
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex'); // Private links: keep them out of search engines

  // Only log initial page loads (not assets like .css, .js, .png etc.)
  const ext = path.extname(req.path).toLowerCase();
  if (!ext || ext === '.html' || ext === '.htm') {
    const slugMatch = req.path.match(/^\/([0-9a-f]{8})/);
    if (slugMatch) {
      logAnalyticsEvent('pageview', {
        ipHash: hashIP(getClientIP(req)),
        slug: slugMatch[1],
        referrer: req.headers['referer'] || req.headers['referrer'] || ''
      });
    }
  }
  next();
}

const serveUploadedSites = express.static(UPLOADS_DIR, {
  extensions: ['html'],
  index: ['index.html']
});

// SITES_HOST serves uploaded sites and nothing else: no landing page, no API, no uploads
app.use((req, res, next) => {
  if (!isSitesHost(req)) return next();
  if (req.path === '/robots.txt') {
    return res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  }
  if (!/^\/[0-9a-f]{8}(\/|$)/.test(req.path)) {
    return res.status(404).send('Not found');
  }
  hostedSiteHeaders(req, res, () => {
    serveUploadedSites(req, res, () => res.status(404).send('Not found'));
  });
});

// Subdomain language detection
app.use((req, res, next) => {
  const host = req.headers['x-forwarded-host'] || req.get('host') || '';
  const parts = host.split('.');
  // Check if first part is a supported language code (e.g. "de" in "de.host-my-page.com")
  if (parts.length > 2 && SUPPORTED_LANGS.includes(parts[0]) && parts[0] !== DEFAULT_LANG) {
    req.detectedLang = parts[0];
  } else {
    req.detectedLang = DEFAULT_LANG;
  }
  next();
});

// CORS: allow upload and checkout requests from main domain and all language subdomains
app.use([`${BASE_PATH}/upload`, `${BASE_PATH}/api/checkout`], (req, res, next) => {
  const origin = req.headers.origin;
  // Build set of allowed origins (main domain + all lang subdomains)
  const allowedOrigins = new Set();
  const customOrigin = process.env.ALLOWED_ORIGIN;
  if (customOrigin) allowedOrigins.add(customOrigin);
  for (const proto of ['https', 'http']) {
    allowedOrigins.add(`${proto}://${BASE_DOMAIN}`);
    for (const lang of SUPPORTED_LANGS) {
      if (lang !== DEFAULT_LANG) allowedOrigins.add(`${proto}://${lang}.${BASE_DOMAIN}`);
    }
  }
  const isAllowed = origin && allowedOrigins.has(origin);
  if (req.method === 'OPTIONS') {
    if (isAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'POST');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
    return res.sendStatus(204);
  }
  // Block cross-origin POST requests from unknown origins
  if (origin && !isAllowed) {
    return res.status(403).json({ success: false, error: 'Cross-origin requests not allowed.' });
  }
  if (isAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  next();
});

// --- Payments (Stripe Checkout): uploads are paid with prepaid credits ---
// The only place the price lives. The client never sends an amount.
// The Stripe account settles in CHF, where the minimum
// charge is CHF 0.50 and €0.50 converts to less than that; €0.59 leaves room for exchange rate changes.
const CREDIT_PACK = { name: 'HostMyPage – 100 uploads', amount: 59, currency: 'eur', credits: 100 };
const CREDIT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I to avoid typos
const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;

const missingStripeEnv = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'].filter(key => !process.env[key]);
if (missingStripeEnv.length) {
  console.warn(`Payments disabled: ${missingStripeEnv.join(' and ')} not set. No upload credits can be bought.`);
}

// Orders are stored in data/payments.json. All reads and writes are synchronous,
// so a load-modify-save sequence can never interleave with another request.
function loadPayments() {
  if (!fs.existsSync(PAYMENTS_FILE)) return { orders: {} };
  // Throws on a corrupt file instead of starting empty and wiping everyone's credits
  return JSON.parse(fs.readFileSync(PAYMENTS_FILE, 'utf-8'));
}

function savePayments(store) {
  const tmpFile = `${PAYMENTS_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(store));
  fs.renameSync(tmpFile, PAYMENTS_FILE);
}

function updateOrder(orderId, fields) {
  const store = loadPayments();
  if (!store.orders[orderId]) return;
  Object.assign(store.orders[orderId], fields, { updatedAt: new Date().toISOString() });
  savePayments(store);
}

// 16 characters from a 32-character alphabet = 80 bits. 256 is a multiple of 32, so there is no modulo bias.
function generateCreditCode() {
  return Array.from(crypto.randomBytes(16), byte => CREDIT_CODE_ALPHABET[byte % 32]).join('');
}

function normalizeCreditCode(value) {
  const code = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-HJ-NP-Z2-9]{16}$/.test(code) ? code : '';
}

// --- Owner key: one credit code for the operator of this site that never runs out ---
// OWNER_CREDIT_CODE holds a code in the same format as a bought one, so it works everywhere a bought
// code works: in the "Have a code?" box, in /api/credits and in the X-Credit-Code upload header.
// It is never stored in payments.json and never consumed. Unset (or malformed) = no owner key.
const OWNER_CREDIT_CODE = normalizeCreditCode(process.env.OWNER_CREDIT_CODE);
const OWNER_CREDITS_REMAINING = 999999; // reported instead of a real balance; the page shows "unlimited"
if (process.env.OWNER_CREDIT_CODE && !OWNER_CREDIT_CODE) {
  console.warn('OWNER_CREDIT_CODE is not a valid credit code (16 characters from A-HJ-NP-Z2-9). The owner key is disabled.');
} else if (OWNER_CREDIT_CODE) {
  console.info('Owner key enabled: uploads with that code are unlimited and free.');
}

function isOwnerCode(code) {
  return Boolean(OWNER_CREDIT_CODE) && timingSafeEq(code, OWNER_CREDIT_CODE);
}

// Lets the rate limiters wave the owner through before any per-IP counting
function ownerRequest(req) {
  return isOwnerCode(normalizeCreditCode(req.headers['x-credit-code']));
}

function findPaidOrderByCode(store, code) {
  if (!code) return undefined;
  return Object.values(store.orders).find(order => order.paymentStatus === 'completed' && order.code === code);
}

// Balance of a credit code, or null if the code is unknown
function getCredits(code) {
  if (isOwnerCode(code)) return { remaining: OWNER_CREDITS_REMAINING, unlimited: true };
  const order = findPaidOrderByCode(loadPayments(), code);
  return order ? { remaining: order.remaining } : null;
}

// Uses one upload credit. Returns the remaining credits, or null if none were left.
function consumeUploadCredit(code) {
  if (isOwnerCode(code)) return OWNER_CREDITS_REMAINING; // the owner key is never used up
  const store = loadPayments();
  const order = findPaidOrderByCode(store, code);
  if (!order || order.remaining < 1) return null;
  order.remaining -= 1;
  order.updatedAt = new Date().toISOString();
  savePayments(store);
  return order.remaining;
}

// Failed orders (expired or declined sessions) are only kept for 48 hours
function pruneFailedOrders() {
  const cutoff = Date.now() - 48 * 60 * 60 * 1000;
  try {
    const store = loadPayments();
    const failedIds = Object.keys(store.orders)
      .filter(id => store.orders[id].paymentStatus === 'failed' && Date.parse(store.orders[id].updatedAt) < cutoff);
    if (failedIds.length === 0) return;
    for (const id of failedIds) delete store.orders[id];
    savePayments(store);
  } catch (err) {
    console.error('Payment cleanup error:', err.message);
  }
}

pruneFailedOrders();
setInterval(pruneFailedOrders, 6 * 60 * 60 * 1000);

// Stripe webhook: the ONLY place that marks an order as paid.
// express.raw keeps the unparsed body, which the signature check needs. No JSON body parser may run before this route.
const PAID_EVENTS = ['checkout.session.completed', 'checkout.session.async_payment_succeeded'];
const FAILED_EVENTS = ['checkout.session.async_payment_failed', 'checkout.session.expired'];

app.post(`${BASE_PATH}/api/stripe/webhook`, express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe || !STRIPE_WEBHOOK_SECRET) return res.status(503).end();

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.warn('[webhook] invalid signature:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  const isPaidEvent = PAID_EVENTS.includes(event.type);
  if (!isPaidEvent && !FAILED_EVENTS.includes(event.type)) return res.json({ received: true });

  const session = event.data.object;
  // Namespaced key: if other apps share the Stripe account, their sessions arrive here too and are ignored
  const orderId = session.metadata?.hostmypage_order_id;

  try {
    const store = loadPayments();
    const order = orderId && store.orders[orderId];
    if (!order) return res.json({ received: true, ignored: 'not a HostMyPage order' });

    const now = new Date().toISOString();
    if (isPaidEvent) {
      // SEPA & co. complete with payment_status "unpaid" and are paid later via async_payment_succeeded.
      // Stripe can deliver an event more than once, so orders that are already completed are skipped.
      if (session.payment_status !== 'paid' || order.paymentStatus === 'completed') {
        return res.json({ received: true });
      }

      // amount_subtotal is the amount before tax and discounts, so it has to match the catalog price
      if (session.amount_subtotal !== order.amount || session.currency !== order.currency) {
        console.error(`[webhook] amount mismatch for order ${orderId}: ${session.amount_subtotal} ${session.currency} != ${order.amount} ${order.currency}`);
        return res.json({ received: true }); // check manually, don't let Stripe redeliver
      }

      Object.assign(order, {
        paymentStatus: 'completed',
        amountPaid: session.amount_total,
        code: generateCreditCode(),
        remaining: order.credits,
        updatedAt: now,
      });
      savePayments(store);
      console.info(`[webhook] order ${orderId} completed`);
    } else if (order.paymentStatus === 'pending') {
      Object.assign(order, { paymentStatus: 'failed', updatedAt: now });
      savePayments(store);
      console.info(`[webhook] order ${orderId} failed (${event.type})`);
    }

    res.json({ received: true });
  } catch (err) {
    console.error(`[webhook] handling ${event.type} for order ${orderId} failed:`, err.message);
    res.status(500).end(); // Stripe retries with backoff for up to 3 days
  }
});

const checkoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
  keyGenerator: (req) => req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip,
  handler: (req, res) => {
    res.status(429).json({ error: 'Too many checkout attempts. Please try again later.' });
  }
});

const creditLookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  skip: ownerRequest,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
  keyGenerator: (req) => req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip,
  handler: (req, res) => {
    res.status(429).json({ error: 'Too many requests. Please try again later.' });
  }
});

// Create a pending order and a Stripe Checkout Session for one credit pack
app.post(`${BASE_PATH}/api/checkout`, checkoutLimiter, async (req, res) => {
  // Without the webhook secret no payment could ever be confirmed, so don't take anyone's money
  if (!stripe || !STRIPE_WEBHOOK_SECRET) return res.status(503).json({ error: 'Payments are not available right now.' });

  const now = new Date().toISOString();
  const order = {
    id: crypto.randomBytes(8).toString('hex'),
    amount: CREDIT_PACK.amount,
    currency: CREDIT_PACK.currency,
    credits: CREDIT_PACK.credits,
    paymentStatus: 'pending',
    sessionId: '',
    createdAt: now,
    updatedAt: now,
  };

  try {
    const store = loadPayments();
    store.orders[order.id] = order;
    savePayments(store);

    // Return to the origin the buyer came from, where the credit code is stored (never a client-supplied URL)
    const protocol = requestProtocol(req);
    const returnUrl = PUBLIC_URL ? `${PUBLIC_URL}${BASE_PATH}/` : langUrl(req.detectedLang, '/', protocol);

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      client_reference_id: order.id,
      metadata: { hostmypage_order_id: order.id },
      payment_intent_data: { metadata: { hostmypage_order_id: order.id } },
      line_items: [{
        quantity: 1,
        price_data: {
          currency: CREDIT_PACK.currency,
          unit_amount: CREDIT_PACK.amount,
          product_data: { name: CREDIT_PACK.name },
        },
      }],
      success_url: `${returnUrl}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${returnUrl}?checkout=cancel`,
      // Before going live with consumers in the EU, see "Going live" in the README:
      // invoice_creation: { enabled: true },
      // automatic_tax: { enabled: true },
      // consent_collection: { terms_of_service: 'required' },
      // custom_text: { terms_of_service_acceptance: { message: 'Ich stimme zu, dass mit der Ausführung vor Ablauf der Widerrufsfrist begonnen wird, und weiß, dass ich dadurch mein Widerrufsrecht verliere.' } },
    });

    updateOrder(order.id, { sessionId: session.id });
    console.info(`[checkout] order ${order.id} → session ${session.id}`);
    res.json({ url: session.url, sessionId: session.id });
  } catch (err) {
    console.error('[checkout] failed:', err.message);
    try { updateOrder(order.id, { paymentStatus: 'failed' }); } catch {}
    res.status(500).json({ error: 'Checkout failed. Please try again.' });
  }
});

// Payment status for the page Stripe redirects back to. Read-only; the session ID is only known to the buyer.
app.get(`${BASE_PATH}/api/checkout/status/:sessionId`, creditLookupLimiter, (req, res) => {
  const { sessionId } = req.params;
  const order = /^cs_[A-Za-z0-9_]+$/.test(sessionId)
    && Object.values(loadPayments().orders).find(o => o.sessionId === sessionId);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.paymentStatus !== 'completed') return res.json({ paymentStatus: order.paymentStatus });
  res.json({ paymentStatus: 'completed', code: order.code, remaining: order.remaining });
});

// Remaining uploads for a credit code (sent as a header so it doesn't end up in URLs or logs)
app.get(`${BASE_PATH}/api/credits`, creditLookupLimiter, (req, res) => {
  const code = normalizeCreditCode(req.headers['x-credit-code']);
  const credits = getCredits(code);
  if (!credits) return res.status(404).json({ error: 'Unknown credit code.' });
  res.json(credits);
});

const NO_CREDITS_ERROR = 'No upload credits left. Get 100 uploads for €0.59 to continue.';

// Reject uploads without credit before accepting up to 50 MB. The credit is only used once the site is published.
function requireUploadCredit(req, res, next) {
  const code = normalizeCreditCode(req.headers['x-credit-code']);
  if (!isOwnerCode(code)) {
    const order = findPaidOrderByCode(loadPayments(), code);
    if (!order || order.remaining < 1) {
      return res.status(402).json({ success: false, error: NO_CREDITS_ERROR });
    }
  }
  req.creditCode = code;
  next();
}

// CSRF token store (in-memory, tokens expire after 10 minutes)
const csrfTokens = new Map();
const CSRF_TOKEN_EXPIRY = 10 * 60 * 1000;

// Clean up expired CSRF tokens periodically
setInterval(() => {
  const now = Date.now();
  for (const [token, timestamp] of csrfTokens) {
    if (now - timestamp > CSRF_TOKEN_EXPIRY) csrfTokens.delete(token);
  }
}, 60 * 1000);

// Endpoint to get a CSRF token (must be fetched from the page before uploading)
app.get(`${BASE_PATH}/api/csrf-token`, (req, res) => {
  const token = crypto.randomBytes(32).toString('hex');
  csrfTokens.set(token, Date.now());
  res.json({ token });
});

// Redirect /staticwebsite -> /staticwebsite/ (trailing slash needed for relative URLs)
if (BASE_PATH) {
  app.get(BASE_PATH, (req, res) => {
    res.redirect(301, `${BASE_PATH}/`);
  });
}

// Admin authentication middleware
function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN) {
    return res.status(503).send('Admin panel disabled. Set ADMIN_TOKEN env variable.');
  }
  const token = req.query.token || req.headers['x-admin-token'];
  if (!timingSafeEq(String(token || ''), ADMIN_TOKEN)) {
    return res.status(401).send('Unauthorized. Provide ?token=YOUR_ADMIN_TOKEN');
  }
  next();
}

// Serve admin page (requires ADMIN_TOKEN)
app.get(`${BASE_PATH}/d7x9k2-panel`, requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// The admin page is only served through the token-protected route above, never as a plain static file
app.get(`${BASE_PATH}/admin.html`, (req, res) => res.status(404).send('Not found'));

// Blog redirect (trailing slash)
app.get(`${BASE_PATH}/blog`, (req, res) => {
  res.redirect(301, `${BASE_PATH}/blog/`);
});

// Dynamic robots.txt
app.get(`${BASE_PATH}/robots.txt`, (req, res) => {
  const protocol = requestProtocol(req);
  const sitemapUrl = `${protocol}://${BASE_DOMAIN}${BASE_PATH}/sitemap.xml`;
  res.type('text/plain').send(
    `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /sites/\n\nSitemap: ${sitemapUrl}\n`
  );
});

// Dynamic sitemap.xml with hreflang alternates
app.get(`${BASE_PATH}/sitemap.xml`, (req, res) => {
  const protocol = requestProtocol(req);
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n';
  xml += '        xmlns:xhtml="http://www.w3.org/1999/xhtml">\n';
  for (const page of SITEMAP_PAGES) {
    for (const lang of SUPPORTED_LANGS) {
      const loc = langUrl(lang, page.path, protocol);
      xml += '  <url>\n';
      xml += `    <loc>${loc}</loc>\n`;
      xml += `    <changefreq>${page.changefreq}</changefreq>\n`;
      xml += `    <priority>${page.priority}</priority>\n`;
      // hreflang alternates for every language + x-default
      for (const altLang of SUPPORTED_LANGS) {
        xml += `    <xhtml:link rel="alternate" hreflang="${altLang}" href="${langUrl(altLang, page.path, protocol)}" />\n`;
      }
      xml += `    <xhtml:link rel="alternate" hreflang="x-default" href="${langUrl(DEFAULT_LANG, page.path, protocol)}" />\n`;
      xml += '  </url>\n';
    }
  }
  xml += '</urlset>\n';
  res.type('application/xml').send(xml);
});

// Dynamic index.html with server-side i18n for SEO
app.get(`${BASE_PATH}/`, (req, res) => {
  const lang = req.detectedLang;
  const protocol = requestProtocol(req);
  const meta = SEO_META[lang] || SEO_META[DEFAULT_LANG];
  const locale = LOCALE_MAP[lang] || LOCALE_MAP[DEFAULT_LANG];
  const canonicalUrl = langUrl(lang, '/', protocol);

  let html = localizedTemplate(lang);

  // Set lang attribute
  html = html.replace('<html lang="en">', `<html lang="${lang}">`);

  // Replace title
  html = html.replace(
    /<title>[^<]*<\/title>/,
    `<title>${meta.title}</title>`
  );

  // Replace meta description
  html = html.replace(
    /<meta name="description" content="[^"]*">/,
    `<meta name="description" content="${meta.description}">`
  );

  // Replace keywords and the Twitter card texts
  html = html.replace(/(<meta name="keywords" content=")[^"]*/, `$1${meta.keywords}`);
  html = html.replace(/(<meta name="twitter:title" content=")[^"]*/, `$1${meta.title}`);
  html = html.replace(/(<meta name="twitter:description" content=")[^"]*/, `$1${meta.description}`);

  // Replace canonical URL
  html = html.replace(
    /<link rel="canonical" href="[^"]*">/,
    `<link rel="canonical" href="${canonicalUrl}">`
  );

  // Replace og:url
  html = html.replace(
    /<meta property="og:url" content="[^"]*">/,
    `<meta property="og:url" content="${canonicalUrl}">`
  );

  // Replace og:locale
  html = html.replace(
    /<meta property="og:locale" content="[^"]*">/,
    `<meta property="og:locale" content="${locale}">`
  );

  // Replace og:title
  html = html.replace(
    /<meta property="og:title" content="[^"]*">/,
    `<meta property="og:title" content="${meta.title}">`
  );

  // Replace og:description
  html = html.replace(
    /<meta property="og:description" content="[^"]*">/,
    `<meta property="og:description" content="${meta.description}">`
  );

  // Build hreflang tags
  let hreflangTags = '';
  for (const altLang of SUPPORTED_LANGS) {
    hreflangTags += `  <link rel="alternate" hreflang="${altLang}" href="${langUrl(altLang, '/', protocol)}" />\n`;
  }
  hreflangTags += `  <link rel="alternate" hreflang="x-default" href="${langUrl(DEFAULT_LANG, '/', protocol)}" />\n`;
  // Inject after canonical
  html = html.replace(
    /(<link rel="canonical" href="[^"]*">)/,
    `$1\n${hreflangTags}`
  );

  // Replace language switcher buttons with anchor links
  for (const switchLang of SUPPORTED_LANGS) {
    const href = langUrl(switchLang, '/', protocol);
    const activeClass = switchLang === lang ? ' active' : '';
    // Replace <button> with <a>
    html = html.replace(
      new RegExp(`<button class="lang-btn[^"]*" data-lang="${switchLang}" title="([^"]*)" aria-label="([^"]*)"></button>`),
      `<a class="lang-btn${activeClass}" data-lang="${switchLang}" title="$1" aria-label="$2" href="${href}"></a>`
    );
  }

  // Inject server-side lang hint so client JS knows the detected language
  html = html.replace(
    "let currentLang = localStorage.getItem('lang') || 'en';",
    `let currentLang = '${lang}';`
  );

  // Track landing page visit for conversion rate
  logAnalyticsEvent('landing', {
    ipHash: hashIP(getClientIP(req)),
    referrer: req.headers['referer'] || req.headers['referrer'] || ''
  });

  res.setHeader('Vary', 'Host');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('html').send(html);
});

// Dynamic serving of legal/blog pages with hreflang injection
function serveWithHreflang(pagePath, filePath) {
  app.get(`${BASE_PATH}${pagePath}`, (req, res) => {
    const protocol = requestProtocol(req);
    let html;
    try {
      html = fs.readFileSync(filePath, 'utf-8');
    } catch {
      return res.status(404).send('Not found');
    }
    // Inject hreflang tags before </head>
    let hreflangTags = '';
    for (const altLang of SUPPORTED_LANGS) {
      hreflangTags += `  <link rel="alternate" hreflang="${altLang}" href="${langUrl(altLang, pagePath, protocol)}" />\n`;
    }
    hreflangTags += `  <link rel="alternate" hreflang="x-default" href="${langUrl(DEFAULT_LANG, pagePath, protocol)}" />\n`;
    html = html.replace('</head>', `${hreflangTags}</head>`);
    res.setHeader('Vary', 'Host');
    res.type('html').send(html);
  });
}

serveWithHreflang('/imprint', path.join(__dirname, 'public', 'imprint.html'));
serveWithHreflang('/privacy', path.join(__dirname, 'public', 'privacy.html'));
serveWithHreflang('/terms', path.join(__dirname, 'public', 'terms.html'));
serveWithHreflang('/disclaimer', path.join(__dirname, 'public', 'disclaimer.html'));
serveWithHreflang('/blog/', path.join(__dirname, 'public', 'blog', 'index.html'));

// Blog articles with hreflang
app.get(`${BASE_PATH}/blog/:slug`, (req, res, next) => {
  const slug = req.params.slug;
  if (!/^[a-z0-9-]+$/.test(slug)) return next();
  const filePath = path.join(__dirname, 'public', 'blog', `${slug}.html`);
  if (!fs.existsSync(filePath)) return next();
  const protocol = requestProtocol(req);
  let html = fs.readFileSync(filePath, 'utf-8');
  let hreflangTags = '';
  for (const altLang of SUPPORTED_LANGS) {
    hreflangTags += `  <link rel="alternate" hreflang="${altLang}" href="${langUrl(altLang, `/blog/${slug}`, protocol)}" />\n`;
  }
  hreflangTags += `  <link rel="alternate" hreflang="x-default" href="${langUrl(DEFAULT_LANG, `/blog/${slug}`, protocol)}" />\n`;
  html = html.replace('</head>', `${hreflangTags}</head>`);
  res.setHeader('Vary', 'Host');
  res.type('html').send(html);
});

// Serve the landing page under BASE_PATH with caching
app.use(`${BASE_PATH}/`, express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    // Cache static assets longer
    if (filePath.endsWith('.png') || filePath.endsWith('.svg')) {
      res.setHeader('Cache-Control', 'public, max-age=86400'); // 1 day
    }
    // Proper content type for sitemap
    if (filePath.endsWith('sitemap.xml')) {
      res.setHeader('Content-Type', 'application/xml');
    }
  }
}));

// Configure multer for file uploads
const upload = multer({
  dest: '/tmp/uploads',
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const isZip = file.mimetype === 'application/zip' || file.mimetype === 'application/x-zip-compressed' || file.originalname.endsWith('.zip');
    const isHtml = file.mimetype === 'text/html' || file.originalname.endsWith('.html') || file.originalname.endsWith('.htm');
    if (isZip || isHtml) {
      cb(null, true);
    } else {
      cb(new Error('Only HTML and ZIP files are allowed'));
    }
  }
});

// --- Magic byte validation ---
const MAGIC_BYTES = {
  zip: [0x50, 0x4B, 0x03, 0x04],
};

function validateMagicBytes(filePath, expectedType) {
  if (expectedType !== 'zip') return true; // HTML is text, no magic bytes
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, 0);
    fs.closeSync(fd);
    const expected = MAGIC_BYTES.zip;
    return expected.every((byte, i) => buf[i] === byte);
  } catch {
    return false;
  }
}

// --- Safe ZIP extraction (Zip Slip + symlink + bomb protection) ---
function safeExtractZip(zipPath, destDir) {
  const zip = new AdmZip(zipPath);
  const zipEntries = zip.getEntries();
  const resolvedDest = fs.realpathSync(destDir);

  // ZIP bomb check: total file count
  if (zipEntries.length > MAX_ZIP_FILES) {
    return { error: `ZIP contains too many files (${zipEntries.length}, max ${MAX_ZIP_FILES}).` };
  }

  // ZIP bomb check: total uncompressed size
  let totalSize = 0;
  for (const entry of zipEntries) {
    totalSize += entry.header.size;
    if (totalSize > MAX_EXTRACTED_SIZE) {
      return { error: `ZIP extracted size exceeds ${MAX_EXTRACTED_SIZE / 1024 / 1024} MB limit.` };
    }
  }

  for (const entry of zipEntries) {
    const entryPath = path.join(destDir, entry.entryName);
    const resolvedEntry = path.resolve(entryPath);

    // Zip Slip: ensure resolved path is within destination
    if (!resolvedEntry.startsWith(resolvedDest + path.sep) && resolvedEntry !== resolvedDest) {
      return { error: 'ZIP contains path traversal entries.' };
    }

    // Symlink protection: the upper 16 bits hold the Unix file mode, 0xA000 is the symlink type (0x8000 a regular file)
    if (((entry.header.attr >>> 16) & 0xF000) === 0xA000) {
      return { error: 'ZIP contains symbolic links.' };
    }

    if (entry.isDirectory) {
      fs.mkdirSync(resolvedEntry, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(resolvedEntry), { recursive: true });
      fs.writeFileSync(resolvedEntry, entry.getData());
    }
  }

  return { error: null };
}

// An update replaces the site's directory, so the directory's own date would restart the clock
function siteCreatedAt(slug) {
  const created = new Date(loadSiteMeta(slug)?.createdAt);
  return isNaN(created) ? fs.statSync(path.join(UPLOADS_DIR, slug)).birthtime : created;
}

// Updates run synchronously, so a dot directory seen here was left behind by a crash.
// If the old version had already been moved away but the new one wasn't in place yet, bring it back.
function recoverInterruptedUpdate(name) {
  const dirPath = path.join(UPLOADS_DIR, name);
  const slug = /^\.old-([0-9a-f]{8})$/.exec(name)?.[1];
  if (slug && loadSiteMeta(slug) && !fs.existsSync(path.join(UPLOADS_DIR, slug))) {
    fs.renameSync(dirPath, path.join(UPLOADS_DIR, slug));
  } else {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
}

// --- Auto-expiry: clean up sites older than SITE_MAX_AGE_DAYS ---
function cleanExpiredSites() {
  if (!fs.existsSync(UPLOADS_DIR)) return;
  const now = Date.now();
  const maxAge = SITE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  try {
    const entries = fs.readdirSync(UPLOADS_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dirPath = path.join(UPLOADS_DIR, entry.name);
      try {
        if (entry.name.startsWith('.')) {
          recoverInterruptedUpdate(entry.name);
          continue;
        }
        if (now - siteCreatedAt(entry.name).getTime() > maxAge) {
          fs.rmSync(dirPath, { recursive: true, force: true });
          deleteSiteMeta(entry.name);
          console.log(`Auto-expired site: ${entry.name}`);
        }
      } catch {}
    }
  } catch (err) {
    console.error('Auto-expiry error:', err.message);
  }
}

// Run cleanup on startup and every 6 hours
cleanExpiredSites();
setInterval(cleanExpiredSites, 6 * 60 * 60 * 1000);

// --- Dangerous file extension blocklist ---
const BLOCKED_EXTENSIONS = new Set([
  '.php', '.php3', '.php4', '.php5', '.phtml',
  '.asp', '.aspx', '.jsp', '.jspx',
  '.cgi', '.pl', '.py', '.rb', '.sh', '.bash',
  '.exe', '.bat', '.cmd', '.com', '.msi', '.dll', '.scr', '.pif',
  '.jar', '.war', '.class',
  '.htaccess', '.htpasswd',
]);

function checkBlockedExtensions(dirPath) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const result = checkBlockedExtensions(fullPath);
      if (result) return result;
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      if (BLOCKED_EXTENSIONS.has(ext)) {
        return `Blocked file type: ${ext} (${entry.name})`;
      }
    }
  }
  return null;
}

// --- Upload content scanner (detect phishing, credential harvesting, etc.) ---
const SUSPICIOUS_PATTERNS = [
  // Obfuscated code
  { pattern: /document\.write\s*\(\s*unescape\s*\(/i, reason: 'Obfuscated code (document.write + unescape)' },
  { pattern: /document\.write\s*\(\s*atob\s*\(/i, reason: 'Obfuscated code (document.write + atob)' },
  { pattern: /eval\s*\(\s*atob\s*\(/i, reason: 'Obfuscated code (eval + atob)' },
  { pattern: /eval\s*\(\s*unescape\s*\(/i, reason: 'Obfuscated code (eval + unescape)' },
  { pattern: /eval\s*\(\s*String\.fromCharCode/i, reason: 'Obfuscated code (eval + fromCharCode)' },
  // Hidden iframes
  { pattern: /<iframe[^>]+style\s*=\s*"[^"]*position\s*:\s*fixed[^"]*width\s*:\s*100%/i, reason: 'Hidden fullscreen iframe overlay' },
  { pattern: /<iframe[^>]+style\s*=\s*"[^"]*visibility\s*:\s*hidden/i, reason: 'Hidden iframe' },
  // Credential harvesting
  { pattern: /<form[^>]+action\s*=\s*"https?:\/\/[^"]+\.(php|asp|aspx|jsp)/i, reason: 'Form posting credentials to external server' },
  { pattern: /type\s*=\s*"password".*action\s*=\s*"https?:\/\//is, reason: 'Password field with external form action' },
  { pattern: /\.php\??(email|user|pass|login|credential)/i, reason: 'Suspected credential exfiltration endpoint' },
  // External script loading (phishing kits, skimmers)
  { pattern: /<script[^>]+src\s*=\s*"https?:\/\/[^"]*\.(tk|ml|ga|cf|gq|buzz|top|work|click|surf)\//i, reason: 'Script loaded from suspicious TLD' },
  // Crypto miners
  { pattern: /coinhive\.min\.js|CoinHive\.Anonymous|coin-hive/i, reason: 'Crypto miner (CoinHive)' },
  { pattern: /webminerpool|minero\.cc|cryptoloot|crypto-loot/i, reason: 'Crypto miner detected' },
  { pattern: /miner\.start\s*\(|startMining\s*\(/i, reason: 'Crypto mining API call' },
  // Redirects to external sites
  { pattern: /<meta[^>]+http-equiv\s*=\s*"refresh"[^>]+url\s*=\s*https?:\/\//i, reason: 'Meta refresh redirect to external URL' },
  { pattern: /window\.location\s*[=.]\s*["']https?:\/\//i, reason: 'JavaScript redirect to external URL' },
  { pattern: /location\s*\.\s*replace\s*\(\s*["']https?:\/\//i, reason: 'JavaScript redirect to external URL' },
  { pattern: /location\s*\.\s*href\s*=\s*["']https?:\/\//i, reason: 'JavaScript redirect to external URL' },
  // Base64 payload hiding (large blobs > 5KB suggest obfuscation)
  { pattern: /atob\s*\(\s*["'][A-Za-z0-9+/=]{5000,}["']\s*\)/i, reason: 'Large Base64-encoded payload (possible obfuscation)' },
  { pattern: /data:text\/html;base64,[A-Za-z0-9+/=]{1000,}/i, reason: 'Base64-encoded HTML data URI' },
];

// Content hash tracking for previously flagged uploads
const FLAGGED_HASHES_FILE = path.join(__dirname, 'data', 'flagged-hashes.json');

function loadFlaggedHashes() {
  try {
    if (fs.existsSync(FLAGGED_HASHES_FILE)) {
      return new Set(JSON.parse(fs.readFileSync(FLAGGED_HASHES_FILE, 'utf-8')));
    }
  } catch {}
  return new Set();
}

function saveFlaggedHash(hash) {
  const hashes = loadFlaggedHashes();
  hashes.add(hash);
  fs.writeFileSync(FLAGGED_HASHES_FILE, JSON.stringify([...hashes]));
}

function hashDirectoryContent(dirPath) {
  const hash = crypto.createHash('sha256');
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      hash.update(hashDirectoryContent(fullPath));
    } else {
      hash.update(entry.name);
      hash.update(fs.readFileSync(fullPath));
    }
  }
  return hash.digest('hex');
}

function scanFileContent(content) {
  for (const { pattern, reason } of SUSPICIOUS_PATTERNS) {
    if (pattern.test(content)) {
      return reason;
    }
  }
  return null;
}

function scanDirectory(dirPath) {
  // Check blocked file extensions first
  const blockedResult = checkBlockedExtensions(dirPath);
  if (blockedResult) return blockedResult;

  // Check content hash against previously flagged uploads
  const contentHash = hashDirectoryContent(dirPath);
  const flaggedHashes = loadFlaggedHashes();
  if (flaggedHashes.has(contentHash)) {
    return 'Content matches a previously flagged upload';
  }

  // Scan file contents
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      // Skip blocked extensions check (already done above) — only scan content
      const result = scanDirectoryContent(fullPath);
      if (result) return result;
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      if (['.html', '.htm', '.js'].includes(ext)) {
        try {
          const content = fs.readFileSync(fullPath, 'utf-8');
          const result = scanFileContent(content);
          if (result) {
            // Save hash so re-uploads of same content are instantly blocked
            saveFlaggedHash(contentHash);
            return `${result} (in ${entry.name})`;
          }
        } catch {}
      }
    }
  }
  return null;
}

// Content-only scan for subdirectories (extension check already done at top level)
function scanDirectoryContent(dirPath) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const result = scanDirectoryContent(fullPath);
      if (result) return result;
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      if (['.html', '.htm', '.js'].includes(ext)) {
        try {
          const content = fs.readFileSync(fullPath, 'utf-8');
          const result = scanFileContent(content);
          if (result) return `${result} (in ${entry.name})`;
        } catch {}
      }
    }
  }
  return null;
}

// Generate a unique slug
function generateSlug() {
  let slug;
  let attempts = 0;
  do {
    slug = crypto.randomBytes(4).toString('hex');
    attempts++;
  } while (fs.existsSync(path.join(UPLOADS_DIR, slug)) && attempts < 10);
  return slug;
}

// Health check (public, so it reveals nothing about the configuration)
app.get(`${BASE_PATH}/api/health`, (req, res) => {
  res.json({ status: 'ok' });
});

// API: List all hosted sites (admin only)
app.get(`${BASE_PATH}/api/sites`, requireAdmin, (req, res) => {
  try {
    if (!fs.existsSync(UPLOADS_DIR)) {
      return res.json({ sites: [] });
    }

    const entries = fs.readdirSync(UPLOADS_DIR, { withFileTypes: true });
    const sites = entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => {
        const dirPath = path.join(UPLOADS_DIR, entry.name);
        const size = getDirectorySize(dirPath);
        return {
          slug: entry.name,
          url: siteUrl(req, entry.name),
          createdAt: siteCreatedAt(entry.name).toISOString(),
          size
        };
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.json({ sites });
  } catch (err) {
    console.error('Error listing sites:', err);
    res.status(500).json({ error: 'Failed to list sites.' });
  }
});

// API: Delete a hosted site (admin only)
app.delete(`${BASE_PATH}/api/sites/:slug`, requireAdmin, (req, res) => {
  const slug = req.params.slug;

  if (!/^[0-9a-f]{8}$/.test(slug)) {
    return res.status(400).json({ error: 'Invalid slug format.' });
  }

  const siteDir = path.join(UPLOADS_DIR, slug);

  if (!fs.existsSync(siteDir)) {
    return res.status(404).json({ error: 'Site not found.' });
  }

  try {
    fs.rmSync(siteDir, { recursive: true, force: true });
    deleteSiteMeta(slug);
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting site:', err);
    res.status(500).json({ error: 'Failed to delete site.' });
  }
});

// --- Per-site metadata (delete token), stored in data/, never under the web-served uploads ---
function saveSiteMeta(slug, meta) {
  fs.writeFileSync(path.join(SITES_META_DIR, `${slug}.json`), JSON.stringify(meta));
}

function loadSiteMeta(slug) {
  try {
    const raw = fs.readFileSync(path.join(SITES_META_DIR, `${slug}.json`), 'utf-8');
    return JSON.parse(raw);
  } catch { return null; }
}

function deleteSiteMeta(slug) {
  try { fs.unlinkSync(path.join(SITES_META_DIR, `${slug}.json`)); } catch {}
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}

// Delete link for the uploader. Always on the main domain, never on SITES_HOST.
function siteDeleteUrl(req, slug, token) {
  const protocol = requestProtocol(req);
  return `${protocol}://${getMainDomainHost(req)}${BASE_PATH}/delete/${slug}/${token}`;
}

// Private page of the uploader to replace the files or delete the site. Same token as the delete link.
function siteManageUrl(req, slug, token) {
  return siteDeleteUrl(req, slug, token).replace('/delete/', '/manage/');
}

// --- User-facing manage and delete flow (token-based, no admin auth required) ---
// GET on the delete link shows a confirmation page. POST actually deletes. Two-step so that link-preview bots
// (messengers, email clients) cannot accidentally delete sites by prefetching the URL.
function timingSafeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// mode: 'manage' | 'updated' | 'confirm' | 'deleted' | 'error'. error: message shown above the upload form
function managePage(req, res, { mode, slug = '', token = '', error = '', status = 200 }) {
  const lang = req.acceptsLanguages(SUPPORTED_LANGS) || DEFAULT_LANG;
  const t = MANAGE_TEXTS[lang];
  const manage = `${BASE_PATH}/manage/${slug}/${token}`;
  const remove = `${BASE_PATH}/delete/${slug}/${token}`;
  const link = slug && siteUrl(req, slug);
  const siteLink = `<p><a class="site" href="${escapeHtml(link)}" target="_blank" rel="noopener">${escapeHtml(link)}</a></p>`;
  let title = t.manageTitle;
  let body;
  if (mode === 'manage') {
    const date = new Intl.DateTimeFormat(lang, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(siteExpiry(siteCreatedAt(slug))));
    body = `${siteLink}
      ${error ? `<p class="failed">${t.failed}: ${escapeHtml(error)}</p>` : ''}
      <p>${t.manageIntro}</p>
      <form method="POST" action="${manage}" enctype="multipart/form-data">
        <input type="file" name="site" accept=".html,.htm,.zip" required aria-label="HTML / ZIP">
        <button type="submit">${t.replace}</button>
      </form>
      <p class="small">${t.expires.replace('{date}', date)}</p>
      <p><a class="cancel" href="${remove}">${t.deleteLink}</a></p>`;
  } else if (mode === 'updated') {
    title = t.updatedTitle;
    body = `<p>${t.updatedText}</p>${siteLink}
      <p><a class="button" href="${escapeHtml(link)}" target="_blank" rel="noopener">${t.open}</a> <a class="cancel" href="${manage}">${t.again}</a></p>`;
  } else if (mode === 'confirm') {
    title = t.deleteTitle;
    body = `${siteLink}<p>${t.deleteText}</p>
      <form method="POST" action="${remove}">
        <button type="submit" class="danger">${t.deleteYes}</button>
        <a class="cancel" href="${BASE_PATH}/">${t.cancel}</a>
      </form>
      <p><a class="cancel" href="${manage}">${t.manageLink}</a></p>`;
  } else if (mode === 'deleted') {
    title = t.deletedTitle;
    body = `<p>${t.deletedText}</p>`;
  } else {
    title = t.invalidTitle;
    body = `<p>${t.invalidText}</p>`;
  }
  res.setHeader('Vary', 'Accept-Language');
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).type('html').send(`<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${title} — HostMyPage</title>
<style>
  *{box-sizing:border-box}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0e0e11;color:#eaeaea;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
  .card{background:#16161a;border:1px solid #2a2a30;border-radius:16px;padding:36px;width:100%;max-width:480px;text-align:center}
  h1{font-size:22px;margin:0 0 14px}
  p{color:#bbb;line-height:1.6}
  .small{font-size:13px;color:#888}
  .failed{color:#ff8a80}
  .site{color:#e8793a;word-break:break-all}
  input[type=file]{display:block;width:100%;margin:20px 0;padding:14px;border:1px dashed #3a3a42;border-radius:10px;color:#bbb;font:inherit;font-size:14px}
  button,a.button{display:inline-block;background:#e8793a;color:#fff;border:0;padding:12px 24px;border-radius:8px;font:inherit;font-size:15px;font-weight:600;cursor:pointer;text-decoration:none}
  button:hover,a.button:hover{background:#d06c32}
  button.danger{background:#c33}
  button.danger:hover{background:#a22}
  a.cancel{display:inline-block;color:#999;text-decoration:none;padding:12px 16px}
  a.cancel:hover{color:#fff}
</style></head><body><div class="card"><h1>${title}</h1>${body}</div></body></html>`);
}

function validDeleteRequest(slug, token) {
  if (!/^[0-9a-f]{8}$/.test(slug) || !/^[0-9a-f]{64}$/.test(token)) return false;
  const meta = loadSiteMeta(slug);
  return Boolean(meta) && timingSafeEq(meta.deleteToken, token);
}

// Only lets requests with a valid private link through
function requireSiteToken(req, res, next) {
  const { slug, token } = req.params;
  if (!validDeleteRequest(slug, token) || !fs.existsSync(path.join(UPLOADS_DIR, slug))) {
    return managePage(req, res, { mode: 'error', status: 404 });
  }
  next();
}

app.get(`${BASE_PATH}/delete/:slug/:token`, requireSiteToken, (req, res) => {
  managePage(req, res, { mode: 'confirm', ...req.params });
});

app.post(`${BASE_PATH}/delete/:slug/:token`, requireSiteToken, (req, res) => {
  removeSite(req.params.slug);
  console.log(`User-initiated delete: slug ${req.params.slug}`);
  managePage(req, res, { mode: 'deleted' });
});

// Updates are free, so unlike paid uploads the successful ones count as well
const updateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
  keyGenerator: (req) => req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip,
  handler: (req, res) => managePage(req, res, { mode: 'manage', ...req.params, error: 'Too many changes. Please try again later.', status: 429 })
});

app.get(`${BASE_PATH}/manage/:slug/:token`, requireSiteToken, (req, res) => {
  managePage(req, res, { mode: 'manage', ...req.params });
});

app.post(`${BASE_PATH}/manage/:slug/:token`, requireSiteToken, updateLimiter, (req, res) => {
  upload.single('site')(req, res, (uploadError) => {
    try {
      if (uploadError) {
        throw publishError(400, uploadError.code === 'LIMIT_FILE_SIZE' ? 'File too large. Maximum size is 50 MB.' : uploadError.message);
      }
      updateUpload(req, req.params.slug);
      managePage(req, res, { mode: 'updated', ...req.params });
    } catch (err) {
      if (!err.status) console.error('Update error:', err);
      managePage(req, res, { mode: 'manage', ...req.params, error: err.status ? err.message : 'Failed to process uploaded file.', status: err.status || 500 });
    }
  });
});

// Rate limiting for uploads: 20 failed attempts per 15 minutes per IP. Successful uploads are paid for,
// so they don't count and buyers can use all their credits in one go.
const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  skipSuccessfulRequests: true,
  skip: ownerRequest,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
  keyGenerator: (req) => req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip,
  handler: (req, res) => {
    res.status(429).json({ success: false, error: 'Too many failed uploads. Please try again later.' });
  }
});

// Verify reCAPTCHA v3 token with Google
async function verifyRecaptcha(token) {
  if (!RECAPTCHA_SECRET_KEY) return { success: true, score: 1.0 }; // Skip if no key configured
  try {
    const response = await fetch('https://www.google.com/recaptcha/api/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `secret=${encodeURIComponent(RECAPTCHA_SECRET_KEY)}&response=${encodeURIComponent(token)}`
    });
    return await response.json();
  } catch (err) {
    console.error('reCAPTCHA verification error:', err);
    return { success: false, score: 0 };
  }
}

// Deletes multer's temp file when an upload is rejected before it was processed
function removeTempUpload(req) {
  if (req.file) fs.unlink(req.file.path, () => {});
}

// --- Publishing, shared by the web upload and the MCP server ---
// An error with a status is meant for the user, everything else is an internal failure.
function publishError(status, message) {
  return Object.assign(new Error(message), { status });
}

// Scans the files for blocked types and suspicious patterns
function rejectSuspiciousContent(slug, dir) {
  const scanResult = scanDirectory(dir);
  if (!scanResult) return;
  console.warn(`Upload rejected (slug ${slug}): ${scanResult}`);
  throw publishError(400, 'Upload rejected: suspicious content detected. If you believe this is a mistake, please contact support.');
}

// Creates a site: writeFiles fills the directory, then the scan runs and one credit is used.
// Throws and leaves nothing behind if any step fails. mcp: the site can be listed and deleted with the credit code.
function publishSite(req, code, { writeFiles, fileSize, fileType, mcp = false }) {
  const slug = generateSlug();
  const siteDir = path.join(UPLOADS_DIR, slug);
  try {
    fs.mkdirSync(siteDir, { recursive: true });
    writeFiles(siteDir);

    rejectSuspiciousContent(slug, siteDir);

    // Private delete link for the uploader. The token lives in data/, outside the web-served uploads.
    const deleteToken = crypto.randomBytes(32).toString('hex');
    const createdAt = new Date();
    saveSiteMeta(slug, { deleteToken, createdAt: createdAt.toISOString(), ...(mcp && { codeHash: hashCreditCode(code) }) });

    // Use one credit. Checked again because the code may have been used up while this upload was in flight.
    const remaining = consumeUploadCredit(code);
    if (remaining === null) throw publishError(402, NO_CREDITS_ERROR);

    // Log upload event (DSGVO-compliant)
    logAnalyticsEvent('upload', {
      ipHash: hashIP(getClientIP(req)),
      userAgent: req.headers['user-agent'] || '',
      fileSize,
      fileType,
      referrer: req.headers['referer'] || req.headers['referrer'] || '',
      slug,
      ...(mcp && { via: 'mcp' })
    });

    return {
      url: siteUrl(req, slug),
      manageUrl: siteManageUrl(req, slug, deleteToken),
      deleteUrl: siteDeleteUrl(req, slug, deleteToken),
      slug,
      expiresAt: siteExpiry(createdAt),
      remaining,
      unlimited: isOwnerCode(code)
    };
  } catch (err) {
    fs.rmSync(siteDir, { recursive: true, force: true });
    deleteSiteMeta(slug);
    throw err;
  }
}

// Changes a site under the same URL. Free, and the expiry date stays. The new version is prepared and scanned
// next to the live one and then swapped in, so visitors never see a half-written or rejected version.
// keepExisting: start from the current files instead of an empty directory.
function updateSite(req, slug, { writeFiles, fileSize, fileType, keepExisting = false, mcp = false }) {
  const siteDir = path.join(UPLOADS_DIR, slug);
  const meta = loadSiteMeta(slug);
  if (!meta || !fs.existsSync(siteDir)) throw publishError(404, 'This site does not exist anymore.');

  // Dot directories are never served and never listed. Same volume as the site, so renaming is atomic.
  const stagingDir = path.join(UPLOADS_DIR, `.new-${slug}`);
  const oldDir = path.join(UPLOADS_DIR, `.old-${slug}`);
  try {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    if (keepExisting) fs.cpSync(siteDir, stagingDir, { recursive: true });
    else fs.mkdirSync(stagingDir);
    writeFiles(stagingDir);

    if (!fs.existsSync(path.join(stagingDir, 'index.html'))) {
      throw publishError(400, 'The site must contain an index.html at the root level.');
    }
    if (countFiles(stagingDir) > MAX_ZIP_FILES || getDirectorySize(stagingDir) > MAX_EXTRACTED_SIZE) {
      throw publishError(400, `The site may have at most ${MAX_ZIP_FILES} files and ${MAX_EXTRACTED_SIZE / 1024 / 1024} MB.`);
    }
    rejectSuspiciousContent(slug, stagingDir);

    fs.rmSync(oldDir, { recursive: true, force: true });
    fs.renameSync(siteDir, oldDir);
    try {
      fs.renameSync(stagingDir, siteDir);
    } catch (err) {
      fs.renameSync(oldDir, siteDir);
      throw err;
    }
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  fs.rmSync(oldDir, { recursive: true, force: true });

  const updatedAt = new Date().toISOString();
  saveSiteMeta(slug, { ...meta, updatedAt });
  logAnalyticsEvent('update', { ipHash: hashIP(getClientIP(req)), fileSize, fileType, slug, ...(mcp && { via: 'mcp' }) });
  return {
    url: siteUrl(req, slug),
    manageUrl: siteManageUrl(req, slug, meta.deleteToken),
    slug,
    updatedAt,
    expiresAt: siteExpiry(siteCreatedAt(slug))
  };
}

function countFiles(dirPath) {
  return fs.readdirSync(dirPath, { withFileTypes: true, recursive: true }).filter(entry => !entry.isDirectory()).length;
}

function siteExpiry(createdAt) {
  return new Date(new Date(createdAt).getTime() + SITE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

// Turns the HTML or ZIP file that multer stored into a site, and always removes the temp file.
// save gets the options for publishSite or updateSite.
function withUploadedFile(req, save) {
  if (!req.file) throw publishError(400, 'No file uploaded.');
  const { path: tmpPath, originalname, mimetype, size } = req.file;
  const isHtml = originalname.endsWith('.html') || originalname.endsWith('.htm') || mimetype === 'text/html';
  try {
    return save({
      fileSize: size,
      fileType: isHtml ? 'html' : 'zip',
      mcp: req.path.startsWith(`${BASE_PATH}/mcp/`),
      writeFiles: (siteDir) => {
        if (isHtml) fs.copyFileSync(tmpPath, path.join(siteDir, 'index.html'));
        else extractSiteZip(tmpPath, siteDir);
      }
    });
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

function publishUpload(req, code) {
  return withUploadedFile(req, options => publishSite(req, code, options));
}

function updateUpload(req, slug) {
  return withUploadedFile(req, options => updateSite(req, slug, options));
}

function extractSiteZip(zipPath, siteDir) {
  // Validate magic bytes (ensure it's actually a ZIP)
  if (!validateMagicBytes(zipPath, 'zip')) throw publishError(400, 'Invalid ZIP file.');

  // Safe ZIP extraction (Zip Slip, symlink, and bomb protection)
  const extractResult = safeExtractZip(zipPath, siteDir);
  if (extractResult.error) throw publishError(400, extractResult.error);

  // Flatten single-root-folder ZIPs
  const entries = fs.readdirSync(siteDir);
  if (entries.length === 1) {
    const singleEntry = path.join(siteDir, entries[0]);
    if (fs.statSync(singleEntry).isDirectory()) {
      for (const f of fs.readdirSync(singleEntry)) {
        fs.renameSync(path.join(singleEntry, f), path.join(siteDir, f));
      }
      fs.rmSync(singleEntry, { recursive: true, force: true });
    }
  }

  if (!fs.existsSync(path.join(siteDir, 'index.html'))) {
    throw publishError(400, 'Your ZIP must contain an index.html at the root level.');
  }
}

function assertValidPath(filePath) {
  const valid = !/[\\\0]/.test(filePath) && filePath.split('/').every(part => part && part !== '.' && part !== '..');
  if (!valid) throw publishError(400, `Invalid file path: ${filePath}`);
}

function writeSiteFiles(siteDir, files) {
  for (const f of files) {
    const target = path.join(siteDir, f.path);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, f.data);
    } catch (err) {
      if (['EEXIST', 'ENOTDIR', 'EISDIR'].includes(err.code)) throw publishError(400, `${f.path} conflicts with a file or folder of the same name.`);
      throw err;
    }
  }
}

// File contents sent by an MCP client: [{ path, data: Buffer }]
function assertValidFiles(files) {
  const seen = new Set();
  for (const { path: filePath } of files) {
    assertValidPath(filePath);
    if (seen.has(filePath)) throw publishError(400, `Duplicate file path: ${filePath}`);
    seen.add(filePath);
  }
}

function publishFiles(req, code, files) {
  assertValidFiles(files);
  if (!files.some(f => f.path === 'index.html')) throw publishError(400, 'The site must contain an index.html at the root level.');
  return publishSite(req, code, {
    fileSize: files.reduce((sum, f) => sum + f.data.length, 0),
    fileType: files.length === 1 ? 'html' : 'files',
    mcp: true,
    writeFiles: (siteDir) => writeSiteFiles(siteDir, files)
  });
}

// Adds or overwrites files and removes the given paths. replaceAll: drop everything that isn't sent.
function updateFiles(req, slug, { files, deletePaths, replaceAll }) {
  assertValidFiles(files);
  deletePaths.forEach(assertValidPath);
  return updateSite(req, slug, {
    fileSize: files.reduce((sum, f) => sum + f.data.length, 0),
    fileType: 'files',
    mcp: true,
    keepExisting: !replaceAll,
    writeFiles: (siteDir) => {
      for (const filePath of deletePaths) {
        const target = path.join(siteDir, filePath);
        if (!fs.existsSync(target)) throw publishError(400, `There is no ${filePath} on this site.`);
        fs.rmSync(target, { recursive: true });
      }
      writeSiteFiles(siteDir, files);
    }
  });
}

// Sites published through MCP remember a hash of the credit code, so the same code can list, change and delete them.
// The code has 80 bits of randomness, so a plain hash can't be reversed by guessing.
function hashCreditCode(code) {
  return crypto.createHash('sha256').update(code).digest('hex');
}

function listSitesByCode(req, code) {
  const codeHash = hashCreditCode(code);
  return fs.readdirSync(SITES_META_DIR)
    .filter(name => name.endsWith('.json'))
    .map(name => ({ slug: name.slice(0, -5), meta: loadSiteMeta(name.slice(0, -5)) }))
    .filter(({ slug, meta }) => meta?.codeHash === codeHash && fs.existsSync(path.join(UPLOADS_DIR, slug)))
    .sort((a, b) => b.meta.createdAt.localeCompare(a.meta.createdAt))
    .map(({ slug, meta }) => ({
      slug,
      url: siteUrl(req, slug),
      createdAt: meta.createdAt,
      ...(meta.updatedAt && { updatedAt: meta.updatedAt }),
      expiresAt: siteExpiry(meta.createdAt),
      manageUrl: siteManageUrl(req, slug, meta.deleteToken),
      deleteUrl: siteDeleteUrl(req, slug, meta.deleteToken)
    }));
}

function removeSite(slug) {
  fs.rmSync(path.join(UPLOADS_DIR, slug), { recursive: true, force: true });
  deleteSiteMeta(slug);
}

// Whether an MCP client may change or delete a site: with the private link's token, or with the code that published it
function mayManageSite({ slug, token }, code) {
  if (!fs.existsSync(path.join(UPLOADS_DIR, slug))) return false;
  if (token) return validDeleteRequest(slug, token);
  const meta = loadSiteMeta(slug);
  return Boolean(meta?.codeHash) && meta.codeHash === hashCreditCode(code);
}

// Upload endpoint
// Order matters: without a paid credit the answer is always 402 (the page asks for payment), never a rate limit.
// creditLookupLimiter only stops floods; uploadLimiter only applies to attempts with a valid credit.
app.post(`${BASE_PATH}/upload`, creditLookupLimiter, requireUploadCredit, uploadLimiter, upload.single('site'), async (req, res) => {
  // CSRF token verification
  const csrfToken = req.body && req.body.csrf_token;
  if (!csrfToken || !csrfTokens.has(csrfToken)) {
    removeTempUpload(req);
    return res.status(403).json({ success: false, error: 'Invalid or missing security token. Please reload and try again.' });
  }
  csrfTokens.delete(csrfToken); // Single-use token

  // Honeypot check: bots fill hidden fields, real users don't
  if (req.body && req.body.website) {
    removeTempUpload(req);
    return res.status(400).json({ success: false, error: 'Failed to process uploaded file.' });
  }

  // reCAPTCHA v3 verification
  const recaptchaToken = req.body && req.body.recaptcha_token;
  if (RECAPTCHA_SECRET_KEY && !recaptchaToken) {
    removeTempUpload(req);
    return res.status(400).json({ success: false, error: 'Security verification missing. Please reload and try again.' });
  }
  if (RECAPTCHA_SECRET_KEY) {
    const captchaResult = await verifyRecaptcha(recaptchaToken);
    if (!captchaResult.success || captchaResult.score < 0.5) {
      console.log(`reCAPTCHA rejected: success=${captchaResult.success}, score=${captchaResult.score}`);
      removeTempUpload(req);
      return res.status(403).json({ success: false, error: 'Security verification failed. Please try again.' });
    }
  }

  try {
    res.json({ success: true, ...publishUpload(req, req.creditCode) });
  } catch (err) {
    if (!err.status) console.error('Upload error:', err);
    res.status(err.status || 400).json({ success: false, error: err.status ? err.message : 'Failed to process uploaded file.' });
  }
});

// MCP server for AI assistants: publish, change, list and delete sites with a credit code
mountMcp(app, {
  basePath: BASE_PATH, upload, uploadLimiter, maxFiles: MAX_ZIP_FILES,
  normalizeCreditCode, isOwnerCode, getCredits,
  publishFiles, publishUpload, updateFiles, updateUpload, listSitesByCode, mayManageSite, removeSite,
  publicBaseUrl: (req) => `${requestProtocol(req)}://${getMainDomainHost(req)}${BASE_PATH}`,
});

// Hosted sites on the main domain. With SITES_HOST they moved to their own origin; old links redirect there.
app.use(`${BASE_PATH}/sites`, (req, res, next) => {
  if (!SITES_HOST) return next();
  const protocol = requestProtocol(req);
  res.redirect(301, `${protocol}://${SITES_HOST}${req.url}`);
}, hostedSiteHeaders, serveUploadedSites);

// API: Report abuse for a hosted site (public, rate-limited)
const reportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
  keyGenerator: (req) => req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip,
});

app.use(`${BASE_PATH}/api/report`, express.json());
app.post(`${BASE_PATH}/api/report`, reportLimiter, (req, res) => {
  const { slug, reason } = req.body || {};
  if (!slug || !/^[0-9a-f]{8}$/.test(slug)) {
    return res.status(400).json({ error: 'Invalid slug.' });
  }
  if (!reason || typeof reason !== 'string' || reason.length > 500) {
    return res.status(400).json({ error: 'Reason is required (max 500 chars).' });
  }
  const report = {
    slug,
    reason: reason.slice(0, 500),
    timestamp: new Date().toISOString(),
    ipHash: hashIP(getClientIP(req)),
  };
  const reportFile = path.join(REPORTS_DIR, `${new Date().toISOString().slice(0, 10)}.json`);
  try {
    let reports = [];
    if (fs.existsSync(reportFile)) {
      reports = JSON.parse(fs.readFileSync(reportFile, 'utf-8'));
    }
    reports.push(report);
    fs.writeFileSync(reportFile, JSON.stringify(reports));
  } catch (err) {
    console.error('Report save error:', err.message);
  }
  res.json({ success: true, message: 'Report received. We will review it shortly.' });
});

// API: Analytics data (admin only, aggregated, DSGVO-compliant)
app.get(`${BASE_PATH}/api/analytics`, requireAdmin, (req, res) => {
  const days = Math.min(parseInt(req.query.days) || 30, 90);
  const events = loadAnalyticsData(days);

  const uploads = events.filter(e => e.type === 'upload');
  const pageviews = events.filter(e => e.type === 'pageview');

  // --- Uploads per day ---
  const uploadsPerDay = {};
  uploads.forEach(e => {
    const day = e.timestamp.slice(0, 10);
    uploadsPerDay[day] = (uploadsPerDay[day] || 0) + 1;
  });

  // --- Uploads per week ---
  const uploadsPerWeek = {};
  uploads.forEach(e => {
    const d = new Date(e.timestamp);
    const weekStart = new Date(d);
    weekStart.setDate(d.getDate() - d.getDay() + 1); // Monday
    const weekKey = weekStart.toISOString().slice(0, 10);
    uploadsPerWeek[weekKey] = (uploadsPerWeek[weekKey] || 0) + 1;
  });

  // --- Unique uploaders (distinct IP hashes) ---
  const uniqueUploaders = new Set(uploads.map(e => e.ipHash)).size;

  // --- Returning uploaders (IP hashes with >1 upload) ---
  const uploaderCounts = {};
  uploads.forEach(e => {
    uploaderCounts[e.ipHash] = (uploaderCounts[e.ipHash] || 0) + 1;
  });
  const returningUploaders = Object.values(uploaderCounts).filter(c => c > 1).length;

  // --- Pageviews per slug ---
  const viewsPerSlug = {};
  pageviews.forEach(e => {
    viewsPerSlug[e.slug] = (viewsPerSlug[e.slug] || 0) + 1;
  });

  // --- Pageviews per day ---
  const pageviewsPerDay = {};
  pageviews.forEach(e => {
    const day = e.timestamp.slice(0, 10);
    pageviewsPerDay[day] = (pageviewsPerDay[day] || 0) + 1;
  });

  // --- Unique visitors (pageviews) ---
  const uniqueVisitors = new Set(pageviews.map(e => e.ipHash)).size;

  // --- Popular hours (upload times) ---
  const uploadsByHour = Array(24).fill(0);
  uploads.forEach(e => {
    const hour = new Date(e.timestamp).getHours();
    uploadsByHour[hour]++;
  });

  // --- File types distribution ---
  const fileTypes = { html: 0, zip: 0 }; // several files sent through MCP count as zip
  uploads.forEach(e => {
    if (e.fileType === 'html') fileTypes.html++;
    else fileTypes.zip++;
  });

  // --- Average file size ---
  const avgFileSize = uploads.length > 0
    ? Math.round(uploads.reduce((sum, e) => sum + (e.fileSize || 0), 0) / uploads.length)
    : 0;

  // --- Top referrers (uploads) ---
  const uploadReferrers = {};
  uploads.forEach(e => {
    if (e.referrer) {
      try {
        const host = new URL(e.referrer).hostname;
        uploadReferrers[host] = (uploadReferrers[host] || 0) + 1;
      } catch {}
    }
  });

  // --- Top referrers (pageviews) ---
  const viewReferrers = {};
  pageviews.forEach(e => {
    if (e.referrer) {
      try {
        const host = new URL(e.referrer).hostname;
        viewReferrers[host] = (viewReferrers[host] || 0) + 1;
      } catch {}
    }
  });

  // --- Homepage visits (approximate: count events for today from landing) ---
  const totalLandingPageViews = events.filter(e => e.type === 'landing').length;

  // --- Conversion rate (uploads / unique landing page visitors) ---
  const landingVisitors = new Set(events.filter(e => e.type === 'landing').map(e => e.ipHash)).size;
  const conversionRate = landingVisitors > 0
    ? (uniqueUploaders / landingVisitors * 100).toFixed(1)
    : null;

  // --- Top viewed sites ---
  const topSites = Object.entries(viewsPerSlug)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([slug, views]) => ({ slug, views }));

  res.json({
    period: { days, from: new Date(Date.now() - days * 86400000).toISOString().slice(0, 10), to: new Date().toISOString().slice(0, 10) },
    totals: {
      uploads: uploads.length,
      pageviews: pageviews.length,
      uniqueUploaders,
      returningUploaders,
      uniqueVisitors,
      avgFileSize,
      conversionRate
    },
    fileTypes,
    uploadsPerDay,
    uploadsPerWeek,
    pageviewsPerDay,
    uploadsByHour,
    topSites,
    uploadReferrers,
    viewReferrers
  });
});

// Multer error handling
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ success: false, error: 'File too large. Maximum size is 50 MB.' });
    }
    return res.status(400).json({ success: false, error: err.message });
  }
  if (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
  next();
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Static Website Hoster running on http://localhost:${PORT}${BASE_PATH}/`);
});
