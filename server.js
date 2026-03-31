require('dotenv').config();
const express = require('express');
const cors = require('cors');
const http = require('http');
const { WebSocketServer } = require('ws');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const { understand } = require('./src/skills/understand');
const { plan } = require('./src/skills/plan');
const { analyze } = require('./src/skills/analyze');
const { report } = require('./src/skills/report');

const PORT = process.env.PORT || 3001;
const upload = multer({ dest: 'uploads/' });

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------

const app = express();
app.use(cors());
app.use(express.json());

const clientDist = path.join(__dirname, 'client', 'dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
}

const server = http.createServer(app);

// ---------------------------------------------------------------------------
// WebSocket — broadcast to all connected clients
// ---------------------------------------------------------------------------

const wss = new WebSocketServer({ server });
const clients = new Set();

wss.on('connection', (ws) => {
  clients.add(ws);
  ws.on('close', () => clients.delete(ws));
});

function broadcast(data) {
  const msg = JSON.stringify(data);
  for (const c of clients) {
    if (c.readyState === 1) c.send(msg);
  }
}

// ---------------------------------------------------------------------------
// Run state
// ---------------------------------------------------------------------------

const runs = new Map();

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

app.post('/api/run', upload.fields([
  { name: 'prd', maxCount: 1 },
  { name: 'eventSpec', maxCount: 1 },
  { name: 'designs', maxCount: 10 },
]), (req, res) => {
  const { url, instruction, figmaUrl } = req.body;
  if (!url) return res.status(400).json({ error: 'url is required' });

  const runId = Date.now().toString();
  runs.set(runId, { status: 'running', report: null, error: null, logs: [], continueResolve: null });
  res.json({ runId, status: 'running' });

  // Read uploaded PRD as text
  let prdText = null;
  if (req.files?.prd?.[0]) {
    try { prdText = fs.readFileSync(req.files.prd[0].path, 'utf-8'); } catch {}
  }

  // Event spec path (passed to analyze if present)
  const eventSpecPath = req.files?.eventSpec?.[0]?.path || null;

  runPipeline(runId, url, instruction || 'Full QA coverage', figmaUrl || null, prdText, eventSpecPath);
});

app.post('/api/continue/:runId', (req, res) => {
  const run = runs.get(req.params.runId);
  if (!run) return res.status(404).json({ error: 'Run not found' });
  if (run.continueResolve) {
    run.continueResolve();
    run.continueResolve = null;
    res.json({ ok: true });
  } else {
    res.status(400).json({ error: 'Run is not paused' });
  }
});

app.get('/api/runs', (_req, res) => {
  const list = [];
  for (const [id, run] of runs) {
    list.push({ runId: id, status: run.status });
  }
  res.json(list);
});

app.get('/api/report/:runId', (req, res) => {
  const run = runs.get(req.params.runId);
  if (!run) return res.status(404).json({ error: 'Run not found' });
  if (run.status !== 'complete') return res.status(400).json({ error: 'Run not complete', status: run.status });
  res.json(run.report);
});

// SPA fallback
app.get('/{*path}', (_req, res) => {
  const index = path.join(clientDist, 'index.html');
  if (fs.existsSync(index)) return res.sendFile(index);
  res.status(404).json({ error: 'Client not built. Run: cd client && npm run build' });
});

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

async function runPipeline(runId, url, instruction, figmaUrl, prdText, _eventSpecPath) {
  const run = runs.get(runId);
  const originalLog = console.log;
  const originalWarn = console.warn;

  function log(msg) {
    originalLog(msg);
    run.logs.push(msg);
    broadcast({ type: 'log', runId, message: msg });
  }

  console.log = (...args) => log(args.join(' '));
  console.warn = (...args) => log(args.join(' '));

  try {
    console.log('[1/5] Understanding the product...');
    const productSummary = await understand({
      url,
      instruction,
      prdText: prdText || null,
      figmaUrl: figmaUrl || null,
      figmaApiKey: process.env.FIGMA_API_KEY || null,
    });

    console.log('[2/5] Generating test cases...');
    const testCases = await plan(productSummary, instruction);

    // Broadcast test cases and pause for user confirmation
    broadcast({ type: 'test_cases', runId, testCases });
    console.log('Test cases generated. Review them and click Continue to proceed.');
    broadcast({ type: 'paused', runId });

    await new Promise((resolve) => { run.continueResolve = resolve; });
    console.log('Continuing...');

    console.log('[3/5] Capturing events (headless)...');
    const capturedData = await headlessCapture(url);

    console.log('[4/5] Analyzing results...');
    const analysis = await analyze(capturedData, testCases, productSummary);

    console.log('[5/5] Generating report...');
    await report(analysis, capturedData, productSummary, testCases);

    run.status = 'complete';
    run.report = analysis;
    console.log('QA run complete!');
    broadcast({ type: 'complete', runId, report: analysis });
  } catch (err) {
    run.status = 'error';
    run.error = err.message;
    console.log(`Error: ${err.message}`);
    broadcast({ type: 'error', runId, message: err.message });
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
}

// ---------------------------------------------------------------------------
// Headless capture — non-interactive Playwright session
// ---------------------------------------------------------------------------

async function headlessCapture(url) {
  const { chromium } = require('playwright');

  const ga4Events = [];
  const apiCalls = [];
  const consoleErrors = [];

  const skipDomains = [
    'google-analytics.com', 'analytics.google.com', 'googletagmanager.com',
    'fonts.googleapis.com', 'fonts.gstatic.com', 'gstatic.com',
    'facebook.net', 'doubleclick.net', 'clarity.ms',
  ];
  const skipExt = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.woff', '.woff2', '.ttf', '.css', '.js', '.map'];

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();

  // GA4 intercept
  await page.route(
    /google-analytics\.com\/g\/collect|analytics\.google\.com\/g\/collect/,
    async (route) => {
      const req = route.request();
      const reqUrl = req.url();
      const method = req.method().toUpperCase();
      const qIdx = reqUrl.indexOf('?');
      const urlParams = qIdx !== -1 ? Object.fromEntries(new URLSearchParams(reqUrl.slice(qIdx + 1))) : {};

      let postBody = '';
      if (method === 'POST') { try { postBody = req.postData() || ''; } catch {} }

      if (method === 'POST' && postBody) {
        for (const seg of postBody.split('\n').map(s => s.trim()).filter(Boolean)) {
          const merged = { ...urlParams, ...Object.fromEntries(new URLSearchParams(seg)) };
          if (merged['en']) {
            ga4Events.push({ eventName: merged['en'], params: merged, timestamp: new Date().toISOString() });
            console.log(`  [GA4] ${merged['en']}`);
          }
        }
      } else if (urlParams['en']) {
        ga4Events.push({ eventName: urlParams['en'], params: urlParams, timestamp: new Date().toISOString() });
        console.log(`  [GA4] ${urlParams['en']}`);
      }

      await route.continue();
    }
  );

  // API calls
  page.on('response', async (response) => {
    const respUrl = response.url().toLowerCase();
    if (skipDomains.some(d => respUrl.includes(d))) return;
    if (skipExt.some(e => respUrl.split('?')[0].endsWith(e))) return;
    const req = response.request();
    if (req.resourceType() !== 'xhr' && req.resourceType() !== 'fetch') return;

    const entry = { method: req.method(), url: response.url(), status: response.status(), timestamp: new Date().toISOString() };
    try {
      const txt = await response.text();
      entry.body = txt.length > 500 ? txt.slice(0, 500) + '...' : txt;
    } catch {}
    apiCalls.push(entry);
  });

  // Console errors
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push({ text: msg.text(), location: msg.location(), timestamp: new Date().toISOString() });
    }
  });

  // Visit homepage
  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
  } catch {}

  // Scroll to trigger lazy content
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(2000);
  }

  // Visit up to 4 internal links
  let links = [];
  try {
    const host = new URL(url).host;
    links = await page.evaluate((h) => {
      const seen = new Set();
      return Array.from(document.querySelectorAll('a[href]'))
        .filter(a => { try { return new URL(a.href).host === h; } catch { return false; } })
        .filter(a => { const p = new URL(a.href).pathname; if (seen.has(p) || p === '/') return false; seen.add(p); return true; })
        .slice(0, 4)
        .map(a => a.href);
    }, host);
  } catch {}

  for (const link of links) {
    try {
      console.log(`  Visiting: ${link}`);
      await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await page.waitForTimeout(3000);
    } catch {}
  }

  // Final flush
  await page.waitForTimeout(5000);
  await browser.close();

  console.log(`  Captured: ${ga4Events.length} GA4, ${apiCalls.length} API, ${consoleErrors.length} errors`);

  const data = {
    url,
    timestamp: new Date().toISOString(),
    ga4_events: ga4Events,
    api_calls: apiCalls,
    console_errors: consoleErrors,
    screenshots: [],
  };

  // Save for other tools
  const outDir = path.join(__dirname, 'outputs');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'captured.json'), JSON.stringify(data, null, 2));
  fs.writeFileSync(path.join(outDir, 'raw-events.json'), JSON.stringify(ga4Events, null, 2));

  return data;
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

server.listen(PORT, () => {
  console.log(`QA Tool server running on http://localhost:${PORT}`);
});
