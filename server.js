// ── server.js — E Lead Scraper Proxy v4.0 ────────────────────────────────────
// Node.js Express server.
// Runs on Render (free tier) or any server.
// The Chrome extension calls this to bypass CORS and fetch emails from websites.
//
// Endpoints:
//   GET /ping                        → health check
//   GET /fetch-email?url=<website>   → returns { email, socialLinks }

const express = require('express');
const cors    = require('cors');
const https   = require('https');
const http    = require('http');
const { URL } = require('url');

const app  = express();
const PORT = process.env.PORT || 3000;

// Allow requests from Chrome extension
app.use(cors({ origin: '*' }));
app.use(express.json());

// ── Email regex ───────────────────────────────────────────────────────────────
const EMAIL_RE = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;

const SOCIAL_PATTERNS = [
  /facebook\.com\/[^"'\s<>?#&]+/gi,
  /instagram\.com\/[^"'\s<>?#&]+/gi,
  /linkedin\.com\/[a-z]+\/[^"'\s<>?#&]+/gi,
  /twitter\.com\/[^"'\s<>?#&]+/gi,
  /tiktok\.com\/@[^"'\s<>?#&]+/gi,
  /youtube\.com\/(channel|c|user)\/[^"'\s<>?#&]+/gi,
];

const EMAIL_BLACKLIST = [
  'noreply', 'no-reply', 'donotreply', 'example.com', 'wixpress.com',
  'squarespace.com', 'amazonaws.com', 'sentry.io', 'cloudflare.com',
  'googletagmanager', 'schema.org', 'w3.org', 'wordpress.com',
];

function isSpam(email) {
  return EMAIL_BLACKLIST.some(b => email.toLowerCase().includes(b));
}

function parseEmails(html) {
  const found = [];
  const raw   = html.match(EMAIL_RE) || [];
  raw.forEach(e => {
    const c = e.toLowerCase();
    if (!isSpam(c) && !found.includes(c)) found.push(c);
  });

  // Obfuscated emails: info [at] company [dot] com
  const obf = html.match(/[a-zA-Z0-9._%+\-]+\s*[\[\(]at[\]\)]\s*[a-zA-Z0-9.\-]+\s*[\[\(]dot[\]\)]\s*[a-zA-Z]{2,}/gi) || [];
  obf.forEach(r => {
    const c = r.toLowerCase()
      .replace(/\s*[\[\(]at[\]\)]\s*/g, '@')
      .replace(/\s*[\[\(]dot[\]\)]\s*/g, '.')
      .replace(/\s/g, '');
    if (!isSpam(c) && !found.includes(c)) found.push(c);
  });

  return found;
}

function parseSocials(html) {
  const found = [];
  for (const re of SOCIAL_PATTERNS) {
    const matches = html.match(re) || [];
    matches.slice(0, 2).forEach(m => {
      const link = 'https://' + m.replace(/^https?:\/\//i, '');
      if (!found.includes(link)) found.push(link);
    });
  }
  return found;
}

// ── HTTP/HTTPS get helper ─────────────────────────────────────────────────────
function getPage(rawUrl) {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(rawUrl);
      const lib    = parsed.protocol === 'https:' ? https : http;
      const opts   = {
        hostname: parsed.hostname,
        path:     parsed.pathname + parsed.search,
        port:     parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        method:   'GET',
        timeout:  8000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36',
          'Accept':     'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      };

      const req = lib.request(opts, (res) => {
        // Follow redirects (max 3)
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          const redirect = res.headers.location.startsWith('http')
            ? res.headers.location
            : parsed.origin + res.headers.location;
          getPage(redirect).then(resolve);
          return;
        }

        const ct = res.headers['content-type'] || '';
        if (!ct.includes('html') && !ct.includes('text')) { resolve(null); return; }

        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; if (body.length > 500_000) res.destroy(); });
        res.on('end', () => resolve(body));
        res.on('error', () => resolve(null));
      });

      req.on('error',   () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.end();
    } catch {
      resolve(null);
    }
  });
}

// ── Core: fetch email from website ───────────────────────────────────────────
async function findEmailForWebsite(websiteUrl) {
  if (!websiteUrl) return { email: null, socialLinks: [] };

  // Normalize URL
  let base = websiteUrl.replace(/\/+$/, '');
  if (!base.startsWith('http')) base = 'https://' + base;

  const pagesToTry = [
    base,
    base + '/contact',
    base + '/contact-us',
    base + '/about',
    base + '/about-us',
    base + '/get-in-touch',
  ];

  let allSocials = [];

  for (const pageUrl of pagesToTry) {
    console.log(`  Fetching: ${pageUrl}`);
    const html = await getPage(pageUrl);
    if (!html) continue;

    const emails  = parseEmails(html);
    const socials = parseSocials(html);
    allSocials    = [...new Set([...allSocials, ...socials])];

    if (emails.length > 0) {
      return { email: emails[0], socialLinks: allSocials };
    }
  }

  return { email: null, socialLinks: allSocials };
}

// ── Routes ────────────────────────────────────────────────────────────────────
app.get('/ping', (_req, res) => {
  res.json({ ok: true, service: 'E Lead Scraper Proxy v4.0' });
});

app.get('/fetch-email', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error: 'Missing ?url= param' });

  console.log(`[/fetch-email] url=${url}`);
  try {
    const result = await findEmailForWebsite(url);
    console.log(`  → email=${result.email}, socials=${result.socialLinks.length}`);
    res.json(result);
  } catch (err) {
    console.error('[/fetch-email] error:', err.message);
    res.json({ email: null, socialLinks: [] });
  }
});

app.listen(PORT, () => {
  console.log(`E Lead Scraper Proxy running on port ${PORT}`);
});
