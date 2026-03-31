require('dotenv').config();
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');

const TARGET_URL = process.argv[2];
if (!TARGET_URL) {
  console.error('Usage: node src/validateEvents.js <target-url>');
  process.exit(1);
}

const INTERACTION_SECONDS = 60;
const OUTPUT_PATH = path.join(__dirname, '..', 'outputs', 'event-report.json');
const RAW_PATH = path.join(__dirname, '..', 'outputs', 'raw-events.json');

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ---------------------------------------------------------------------------
// GA4 intercept helpers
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

async function setupGA4Intercept(page, capturedEvents) {
  await page.route(
    /google-analytics\.com\/g\/collect|analytics\.google\.com\/g\/collect/,
    async (route) => {
      const request = route.request();
      const url = request.url();
      const method = request.method().toUpperCase();

      console.log(`  [GA4 intercept] ${method} ${url.slice(0, 200)}`);

      let postBody = '';
      if (method === 'POST') {
        try { postBody = request.postData() || ''; } catch {}
      }

      const events = parseGA4Request(url, method, postBody);
      for (const params of events) {
        if (params['en']) {
          capturedEvents.push({ eventName: params['en'], params });
          console.log(`    → event: ${params['en']}  tid: ${params['tid'] || '(none)'}`);
        }
      }

      await route.continue();
    }
  );
}

// ---------------------------------------------------------------------------
// Deduplicate events — one example per unique event name, count occurrences
// ---------------------------------------------------------------------------

function deduplicateEvents(capturedEvents) {
  const map = {};
  for (const { eventName, params } of capturedEvents) {
    if (!map[eventName]) {
      map[eventName] = { eventName, params, times_fired: 0 };
    }
    map[eventName].times_fired++;
  }
  return Object.values(map);
}

// ---------------------------------------------------------------------------
// Claude validation
// ---------------------------------------------------------------------------

async function validateWithClaude(dedupedEvents) {
  const prompt = `You are a GA4 analytics QA engineer. A tester has just interacted with a web product and these GA4 events were captured. Validate each event for correctness.

For each event, check:
- Are standard fields present? (en = event name, tid = measurement ID, uid if user is logged in)
- For events with ep. prefixed custom parameters: are the critical ones present and non-empty? (ep.vendor, ep.feature_id, ep.flow_id, ep.journey_step, ep.user_unique_id, ep.user_session_id, ep.page_name, ep.device_type)
- Does ep.journey_step match the event name?
- Does ep.vendor equal "EK"?
- Does ep.feature_id make sense for the flow (e.g. BMC events should have ep.feature_id = BMC)?
- Are there any params that look wrong, missing, or suspicious?
- Flag duplicate events that fired more than once for the same user action
- Flag any event that fired 0 times but should have based on the flow name

Captured events (deduplicated by event name, showing one example per unique event):
${JSON.stringify(dedupedEvents, null, 2)}

Return a JSON object exactly like this — no markdown, no explanation:
{
  "summary": { "total_events": 0, "passed": 0, "failed": 0, "warnings": 0 },
  "validations": [
    {
      "event_name": "example_event",
      "status": "pass" | "fail" | "warning",
      "times_fired": 0,
      "issues": ["list of issues if any"],
      "params_checked": ["ep.vendor", "ep.flow_id"],
      "note": "one line summary"
    }
  ]
}`;

  console.log('\nSending captured events to Claude for validation...');

  const msg = await client.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 4096,
    messages: [{ role: 'user', content: prompt }],
  });

  const raw = msg.content[0].text.trim();

  // Strip markdown fences if present
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(`Claude returned non-JSON response:\n${raw}`);
  }

  return JSON.parse(jsonMatch[0]);
}

// ---------------------------------------------------------------------------
// Console summary
// ---------------------------------------------------------------------------

function printSummary(report) {
  const { summary, validations } = report;
  const line = '─'.repeat(64);

  console.log(`\n${line}`);
  console.log('  GA4 EVENT VALIDATION REPORT  (Claude-powered)');
  console.log(line);
  console.log(`  URL      : ${TARGET_URL}`);
  console.log(`  Events   : ${summary.total_events}   ✓ ${summary.passed} passed   ✗ ${summary.failed} failed   ⚠ ${summary.warnings} warnings`);
  console.log(line);
  console.log(`  ${'EVENT NAME'.padEnd(30)} ${'STATUS'.padEnd(10)} ${'FIRED'.padEnd(7)} ISSUES`);
  console.log(line);

  for (const v of validations) {
    const icon =
      v.status === 'pass' ? '✓' :
      v.status === 'fail' ? '✗' : '⚠';
    const issueText = v.issues && v.issues.length > 0 ? v.issues[0] : v.note || '';
    console.log(
      `  ${icon} ${v.event_name.padEnd(29)} ${v.status.padEnd(10)} ${String(v.times_fired).padEnd(7)} ${issueText.slice(0, 40)}`
    );
    // Print additional issues indented
    if (v.issues && v.issues.length > 1) {
      for (const issue of v.issues.slice(1)) {
        console.log(`  ${''.padEnd(51)} ${issue.slice(0, 40)}`);
      }
    }
  }

  console.log(`\n${line}\n`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log(`\nOpening browser → ${TARGET_URL}`);
  console.log(`Interact for ${INTERACTION_SECONDS}s — browser closes automatically.\n`);

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();

  const capturedEvents = [];
  await setupGA4Intercept(page, capturedEvents);

  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

  for (let i = INTERACTION_SECONDS; i > 0; i--) {
    process.stdout.write(`\r  Closing in ${String(i).padStart(2, '0')}s — interact with the page...`);
    await page.waitForTimeout(1000);
  }
  process.stdout.write('\n');

  await browser.close();
  console.log(`\nBrowser closed. Captured ${capturedEvents.length} GA4 event(s).`);

  const outputDir = path.join(__dirname, '..', 'outputs');
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  // Save all raw events
  fs.writeFileSync(RAW_PATH, JSON.stringify(capturedEvents, null, 2), 'utf-8');
  console.log(`Raw events saved → outputs/raw-events.json`);

  if (capturedEvents.length === 0) {
    console.log('No GA4 events captured — nothing to validate.');
    process.exit(0);
  }

  const dedupedEvents = deduplicateEvents(capturedEvents);
  console.log(`Unique event names: ${dedupedEvents.length}`);

  const claudeReport = await validateWithClaude(dedupedEvents);

  // Attach timestamp and URL to summary
  claudeReport.summary.url = TARGET_URL;
  claudeReport.summary.timestamp = new Date().toISOString();
  claudeReport.summary.total_raw_events = capturedEvents.length;

  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(claudeReport, null, 2), 'utf-8');
  console.log(`Report saved → outputs/event-report.json`);

  printSummary(claudeReport);

  // Generate HTML report and open in browser
  const { generate } = require('./generateReport');
  generate({ open: true });
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
