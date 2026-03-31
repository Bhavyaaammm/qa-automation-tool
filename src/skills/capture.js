require('dotenv').config();
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SCREENSHOTS_DIR = path.join(__dirname, '..', '..', 'outputs', 'screenshots');
const OUTPUT_PATH = path.join(__dirname, '..', '..', 'outputs', 'captured.json');

// ---------------------------------------------------------------------------
// GA4 parsing helpers
// ---------------------------------------------------------------------------

function parseQueryString(str) {
  const params = {};
  try {
    for (const [k, v] of new URLSearchParams(str).entries()) {
      params[k] = v;
    }
  } catch {}
  return params;
}

function parseGA4Request(url, method, postBody) {
  const events = [];
  const qIdx = url.indexOf('?');
  const urlParams = qIdx !== -1 ? parseQueryString(url.slice(qIdx + 1)) : {};

  if (method === 'POST' && postBody) {
    const segments = postBody.split('\n').map((s) => s.trim()).filter(Boolean);
    for (const seg of segments) {
      const merged = { ...urlParams, ...parseQueryString(seg) };
      if (merged['en']) events.push(merged);
    }
  } else {
    if (urlParams['en']) events.push(urlParams);
  }
  return events;
}

// ---------------------------------------------------------------------------
// Readline helper
// ---------------------------------------------------------------------------

function waitForEnter(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, () => {
      rl.close();
      resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// Print test checklist (only automated: false cases, grouped by type)
// ---------------------------------------------------------------------------

function printChecklist(url, testCases) {
  const manualCases = testCases.filter((tc) => tc.automated === false);
  const byType = {};
  for (const tc of manualCases) {
    const t = tc.type || 'other';
    if (!byType[t]) byType[t] = [];
    byType[t].push(tc);
  }

  const dbl = '═'.repeat(50);
  const sgl = '─'.repeat(50);

  console.log(`\n${dbl}`);
  console.log(`  great.cards QA Session`);
  console.log(`  URL: ${url}`);
  console.log(dbl);

  if (manualCases.length === 0) {
    console.log('\n  No manual test cases — all are automated.');
  } else {
    console.log('\n  MANUAL TEST CASES — please execute these:\n');

    for (const [type, cases] of Object.entries(byType)) {
      console.log(`  ${type.toUpperCase()} (${cases.length})`);
      console.log(`  ${sgl}`);
      for (const tc of cases) {
        console.log(`  ${tc.id} · ${tc.title}`);
        console.log(`    → Expected: ${tc.expected_result.slice(0, 80)}`);
        if (tc.event_to_check) {
          console.log(`    → Event: ${tc.event_to_check}`);
        }
      }
      console.log('');
    }
  }

  console.log('  Browser is open. Execute the steps above.');
  console.log(dbl);
}

// ---------------------------------------------------------------------------
// Determine if a URL is a skip target (analytics, fonts, static assets)
// ---------------------------------------------------------------------------

function isSkippableUrl(urlStr) {
  const skip = [
    'google-analytics.com',
    'analytics.google.com',
    'googletagmanager.com',
    'googleapis.com/css',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
    'gstatic.com',
    'google.com/js',
    'facebook.net',
    'facebook.com',
    'doubleclick.net',
    'cdn.jsdelivr.net',
    'cdnjs.cloudflare.com',
  ];
  const skipExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.woff', '.woff2', '.ttf', '.css', '.js', '.map'];

  const lower = urlStr.toLowerCase();
  if (skip.some((s) => lower.includes(s))) return true;
  if (skipExtensions.some((ext) => lower.split('?')[0].endsWith(ext))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Main exported function
// ---------------------------------------------------------------------------

async function capture(url, testCases) {
  if (!url) throw new Error('url is required');
  if (!testCases || !Array.isArray(testCases)) throw new Error('testCases array is required');

  // Ensure screenshots dir exists
  if (!fs.existsSync(SCREENSHOTS_DIR)) {
    fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  }

  const capturedEvents = [];
  const capturedAPICalls = [];
  const capturedConsoleErrors = [];
  const capturedScreenshots = [];

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();

  // ── 1. GA4 events interceptor ──────────────────────────────────────────

  await page.route(
    /google-analytics\.com\/g\/collect|analytics\.google\.com\/g\/collect/,
    async (route) => {
      const request = route.request();
      const reqUrl = request.url();
      const method = request.method().toUpperCase();

      let postBody = '';
      if (method === 'POST') {
        try { postBody = request.postData() || ''; } catch {}
      }

      const events = parseGA4Request(reqUrl, method, postBody);
      for (const params of events) {
        if (params['en']) {
          capturedEvents.push({
            eventName: params['en'],
            params,
            timestamp: new Date().toISOString(),
          });
          console.log(`  [GA4] ${params['en']}  tid: ${params['tid'] || '(none)'}`);
        }
      }

      await route.continue();
    }
  );

  // ── 2. API calls interceptor ───────────────────────────────────────────

  page.on('response', async (response) => {
    const respUrl = response.url();

    if (isSkippableUrl(respUrl)) return;

    const request = response.request();
    const resourceType = request.resourceType();
    if (resourceType !== 'xhr' && resourceType !== 'fetch') return;

    const entry = {
      method: request.method(),
      url: respUrl,
      status: response.status(),
      timestamp: new Date().toISOString(),
      body: null,
    };

    try {
      const text = await response.text();
      // Try to parse as JSON; truncate if large
      try {
        const json = JSON.parse(text);
        const str = JSON.stringify(json);
        entry.body = str.length > 500 ? str.slice(0, 500) + '...' : str;
      } catch {
        entry.body = text.length > 500 ? text.slice(0, 500) + '...' : text;
      }
    } catch {}

    capturedAPICalls.push(entry);
    console.log(`  [API] ${entry.method} ${entry.status} ${respUrl.slice(0, 100)}`);
  });

  // ── 3. Console errors interceptor ──────────────────────────────────────

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      capturedConsoleErrors.push({
        text: msg.text(),
        location: msg.location(),
        timestamp: new Date().toISOString(),
      });
      console.log(`  [ERR] ${msg.text().slice(0, 100)}`);
    }
  });

  // ── 4. Screenshot on navigation ────────────────────────────────────────

  page.on('framenavigated', async (frame) => {
    if (frame !== page.mainFrame()) return;
    try {
      await page.waitForTimeout(1000);
      const pageUrl = page.url();
      const ts = Date.now();
      const pageName = pageUrl
        .replace(/^https?:\/\//, '')
        .replace(/[^a-zA-Z0-9]/g, '_')
        .slice(0, 60);
      const filename = `${ts}-${pageName}.png`;
      const filepath = path.join(SCREENSHOTS_DIR, filename);
      await page.screenshot({ path: filepath, fullPage: true });
      capturedScreenshots.push({ url: pageUrl, file: filename, timestamp: new Date().toISOString() });
      console.log(`  [SCREENSHOT] ${filename}`);
    } catch {}
  });

  // ── Navigate and let the tester interact ───────────────────────────────

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  } catch (err) {
    console.warn(`  Warning: page load: ${err.message}`);
  }

  printChecklist(url, testCases);

  await waitForEnter('  Press ENTER when done ► ');

  // Wait for trailing GA4 flushes
  console.log('\n  Waiting 5s for GA4 flushes...');
  await page.waitForTimeout(5000);

  await browser.close();

  // ── Save captured data ─────────────────────────────────────────────────

  const captured = {
    url,
    timestamp: new Date().toISOString(),
    ga4_events: capturedEvents,
    api_calls: capturedAPICalls,
    console_errors: capturedConsoleErrors,
    screenshots: capturedScreenshots,
  };

  const outputDir = path.dirname(OUTPUT_PATH);
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(captured, null, 2), 'utf-8');

  console.log(`\nCapture complete.`);
  console.log(`  GA4 events:      ${capturedEvents.length}`);
  console.log(`  API calls:       ${capturedAPICalls.length}`);
  console.log(`  Console errors:  ${capturedConsoleErrors.length}`);
  console.log(`  Screenshots:     ${capturedScreenshots.length}`);
  console.log(`  Saved → outputs/captured.json`);

  return captured;
}

module.exports = { capture };
