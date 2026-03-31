require('dotenv').config();
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const Anthropic = require('@anthropic-ai/sdk');

const TARGET_URL = process.argv[2];
if (!TARGET_URL) {
  console.error('Usage: node src/runAllTests.js <target-url>');
  process.exit(1);
}

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const TEST_CASES_PATH = path.join(__dirname, '..', 'outputs', 'test-cases.json');
const RUN_REPORT_PATH = path.join(__dirname, '..', 'outputs', 'run-report.json');
const RUN_RAW_PATH = path.join(__dirname, '..', 'outputs', 'run-raw-events.json');
const RUN_HTML_PATH = path.join(__dirname, '..', 'outputs', 'run-report.html');

// ---------------------------------------------------------------------------
// GA4 intercept (same logic as validateEvents.js)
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

      let postBody = '';
      if (method === 'POST') {
        try { postBody = request.postData() || ''; } catch {}
      }

      const events = parseGA4Request(url, method, postBody);
      for (const params of events) {
        if (params['en']) {
          capturedEvents.push({ eventName: params['en'], params });
          console.log(`    [GA4] ${params['en']}  tid: ${params['tid'] || '(none)'}`);
        }
      }

      await route.continue();
    }
  );
}

// ---------------------------------------------------------------------------
// Readline helper — wait for ENTER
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
// Group test cases by flow
// ---------------------------------------------------------------------------

function groupByFlow(testCases) {
  const groups = {};
  for (const tc of testCases) {
    const flow = tc.flow || 'other';
    if (!groups[flow]) groups[flow] = [];
    groups[flow].push(tc);
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Print the flow prompt showing all test cases the tester should execute
// ---------------------------------------------------------------------------

function printFlowPrompt(flowName, testCases) {
  const line = '─'.repeat(60);
  console.log(`\n${line}`);
  console.log(`  FLOW: ${flowName} (${testCases.length} test cases)`);
  console.log(`  Please manually execute these steps:\n`);

  for (const tc of testCases) {
    console.log(`  ${tc.id}: ${tc.title}`);
    for (const step of tc.steps) {
      console.log(`    ${step}`);
    }
    if (tc.event_to_check) {
      console.log(`    [Event to verify: ${tc.event_to_check}]`);
    }
    console.log('');
  }

  console.log(`  Browser is open. Interact now.`);
  console.log(line);
}

// ---------------------------------------------------------------------------
// Deduplicate events for Claude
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
// Claude validation (same prompt as validateEvents.js)
// ---------------------------------------------------------------------------

async function validateWithClaude(allRawEvents) {
  const dedupedEvents = deduplicateEvents(allRawEvents);

  if (dedupedEvents.length === 0) {
    return {
      summary: { total_events: 0, passed: 0, failed: 0, warnings: 0 },
      validations: [],
    };
  }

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

  console.log('\nSending all captured events to Claude for validation...');

  const msg = await client.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 4096,
    messages: [{ role: 'user', content: prompt }],
  });

  const raw = msg.content[0].text.trim();
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error(`Claude returned non-JSON response:\n${raw}`);
  return JSON.parse(jsonMatch[0]);
}

// ---------------------------------------------------------------------------
// Console summary table
// ---------------------------------------------------------------------------

function printSummary(report) {
  const { summary, flows } = report;
  const line = '─'.repeat(64);

  console.log(`\n${line}`);
  console.log('  TEST RUN REPORT');
  console.log(line);
  console.log(`  URL       : ${summary.url}`);
  console.log(`  Timestamp : ${summary.timestamp}`);
  console.log(`  Tests     : ${summary.total_tests}   ✓ ${summary.passed} passed   ✗ ${summary.failed} failed`);
  console.log(line);
  console.log(`  ${'ID'.padEnd(8)} ${'STATUS'.padEnd(8)} ${'EVENT'.padEnd(24)} TITLE`);
  console.log(line);

  for (const flow of flows) {
    console.log(`\n  Flow: ${flow.flow}  (events captured: ${flow.events_captured.join(', ') || 'none'})`);
    for (const r of flow.test_results) {
      const icon = r.status === 'pass' ? '✓' : '✗';
      const evLabel = r.event_to_check
        ? (r.event_captured ? r.event_to_check : r.event_to_check + ' MISSING')
        : '—';
      console.log(
        `  ${icon} ${r.id.padEnd(7)} ${r.status.toUpperCase().padEnd(8)} ${evLabel.padEnd(24)} ${r.title.slice(0, 34)}`
      );
    }
  }

  console.log(`\n${line}\n`);
}

// ---------------------------------------------------------------------------
// HTML report generation (reuses generateReport.js for the Claude validation
// section, but also adds a test-case results section)
// ---------------------------------------------------------------------------

function generateRunHTML(report) {
  const { summary, flows, claude_validation } = report;

  function esc(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function badge(label, count, color) {
    return `<span style="display:inline-block;padding:6px 16px;border-radius:20px;font-size:14px;font-weight:700;color:#fff;background:${color};margin-right:8px">${count} ${label}</span>`;
  }
  function statusBadge(status) {
    const map = { pass: '#22c55e', fail: '#ef4444', warning: '#f59e0b', missing: '#6b7280' };
    const bg = map[status] || map.warning;
    return `<span style="display:inline-block;padding:4px 14px;border-radius:12px;font-size:12px;font-weight:700;color:#fff;background:${bg}">${esc(status).toUpperCase()}</span>`;
  }

  // Flow sections with test results
  const flowSections = flows.map((flow) => {
    const testRows = flow.test_results.map((r) => {
      const bg = r.status === 'pass' ? '#f0fdf4' : '#fef2f2';
      const evText = r.event_to_check
        ? (r.event_captured ? `✓ ${r.event_to_check}` : `✗ ${r.event_to_check} MISSING`)
        : '—';
      return `<tr style="background:${bg}">
        <td style="padding:10px 14px;font-weight:600;font-size:13px">${esc(r.id)}</td>
        <td style="padding:10px 14px;font-size:13px">${esc(r.title)}</td>
        <td style="padding:10px 14px;font-size:13px">${evText}</td>
        <td style="padding:10px 14px">${statusBadge(r.status)}</td>
      </tr>`;
    }).join('');

    return `
    <div style="background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,0.06)">
      <h3 style="margin:0 0 4px;font-size:18px;color:#111827">Flow: ${esc(flow.flow)}</h3>
      <div style="font-size:13px;color:#6b7280;margin-bottom:14px">
        ${flow.test_results.length} test(s) &bull; Events captured: ${flow.events_captured.length > 0 ? flow.events_captured.map(e => esc(e)).join(', ') : 'none'}
      </div>
      <table style="width:100%;border-collapse:collapse">
        <thead>
          <tr style="background:#f9fafb;border-bottom:2px solid #e5e7eb">
            <th style="padding:8px 14px;text-align:left;font-size:12px;color:#6b7280;text-transform:uppercase">ID</th>
            <th style="padding:8px 14px;text-align:left;font-size:12px;color:#6b7280;text-transform:uppercase">Title</th>
            <th style="padding:8px 14px;text-align:left;font-size:12px;color:#6b7280;text-transform:uppercase">Event</th>
            <th style="padding:8px 14px;text-align:left;font-size:12px;color:#6b7280;text-transform:uppercase">Status</th>
          </tr>
        </thead>
        <tbody>${testRows}</tbody>
      </table>
    </div>`;
  }).join('');

  // Claude validation cards
  const cv = claude_validation || { summary: {}, validations: [] };
  const claudeCards = (cv.validations || []).map((v) => {
    const issuesHTML = v.issues && v.issues.length > 0
      ? v.issues.map((i) => `<div style="padding:3px 0;color:#ef4444;font-size:13px">&#x2022; ${esc(i)}</div>`).join('')
      : '<div style="color:#22c55e;font-size:13px">No issues</div>';
    return `
    <div style="background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:20px;margin-bottom:12px;box-shadow:0 1px 3px rgba(0,0,0,0.06)">
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px">
        <div>
          <span style="font-size:16px;font-weight:700;color:#111827">${esc(v.event_name)}</span>
          <span style="margin-left:10px;font-size:13px;color:#6b7280">Fired ${v.times_fired}x</span>
        </div>
        ${statusBadge(v.status)}
      </div>
      ${v.note ? `<div style="margin-top:6px;font-size:13px;color:#6b7280">${esc(v.note)}</div>` : ''}
      <div style="margin-top:8px">${issuesHTML}</div>
    </div>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>QA Test Run Report</title>
</head>
<body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f3f4f6;color:#111827">
  <div style="max-width:960px;margin:0 auto;padding:32px 20px">

    <div style="background:#fff;border-radius:16px;padding:32px;margin-bottom:24px;box-shadow:0 1px 3px rgba(0,0,0,0.06)">
      <h1 style="margin:0 0 4px;font-size:28px;color:#111827">great.cards QA Test Run Report</h1>
      <div style="font-size:14px;color:#6b7280;margin-bottom:16px">
        URL: <a href="${esc(summary.url)}" style="color:#6366f1">${esc(summary.url)}</a>
        &nbsp;&bull;&nbsp; ${esc(new Date(summary.timestamp).toLocaleString())}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
        ${badge('Tests', summary.total_tests, '#6366f1')}
        ${badge('Passed', summary.passed, '#22c55e')}
        ${badge('Failed', summary.failed, '#ef4444')}
      </div>
    </div>

    <h2 style="font-size:20px;margin:0 0 16px;color:#111827">Test Results by Flow</h2>
    ${flowSections}

    <h2 style="font-size:20px;margin:32px 0 16px;color:#111827">Claude Event Validation</h2>
    ${claudeCards || '<p style="color:#6b7280">No events to validate.</p>'}

    <div style="margin-top:32px;text-align:center;font-size:12px;color:#9ca3af">
      Generated by QA Automation Tool &bull; Claude-powered validation
    </div>
  </div>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (!fs.existsSync(TEST_CASES_PATH)) {
    throw new Error('outputs/test-cases.json not found — run generateTests.js first');
  }

  const allCases = JSON.parse(fs.readFileSync(TEST_CASES_PATH, 'utf-8'));
  const flowGroups = groupByFlow(allCases);
  const flowNames = Object.keys(flowGroups);

  console.log(`Loaded ${allCases.length} test cases across ${flowNames.length} flows: ${flowNames.join(', ')}`);
  console.log(`Target: ${TARGET_URL}\n`);

  const browser = await chromium.launch({ headless: false });

  // Store per-flow results
  const flowResults = [];     // report.flows array
  const allRawEvents = [];    // every captured GA4 event across all flows

  for (let fi = 0; fi < flowNames.length; fi++) {
    const flowName = flowNames[fi];
    const testCases = flowGroups[flowName];
    const flowEvents = [];    // events captured during this flow

    // Open a fresh context for each flow
    const context = await browser.newContext();
    const page = await context.newPage();
    await setupGA4Intercept(page, flowEvents);

    // Navigate to the target URL
    try {
      await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } catch (err) {
      console.warn(`  Warning: page load: ${err.message}`);
    }

    // Show the tester what to do
    printFlowPrompt(flowName, testCases);

    // Wait for the tester to finish
    await waitForEnter('  Press ENTER when done with this flow... ');

    // Brief pause for trailing GA4 flushes
    await page.waitForTimeout(3000);
    await context.close();

    console.log(`  Flow "${flowName}" done — captured ${flowEvents.length} GA4 event(s)\n`);

    // Collect unique event names captured in this flow
    const uniqueEvents = [...new Set(flowEvents.map((e) => e.eventName))];
    allRawEvents.push(...flowEvents);

    // Match test cases to captured events
    const testResults = testCases.map((tc) => {
      if (!tc.event_to_check) {
        // No event to check — mark pass (manual-only test)
        return {
          id: tc.id,
          title: tc.title,
          event_to_check: null,
          event_captured: false,
          status: 'pass',
        };
      }

      const captured = flowEvents.some((e) => e.eventName === tc.event_to_check);
      return {
        id: tc.id,
        title: tc.title,
        event_to_check: tc.event_to_check,
        event_captured: captured,
        status: captured ? 'pass' : 'fail',
      };
    });

    flowResults.push({
      flow: flowName,
      events_captured: uniqueEvents,
      test_results: testResults,
    });
  }

  await browser.close();
  console.log('All flows complete.');

  // Claude validation of all captured events
  const claudeValidation = await validateWithClaude(allRawEvents);
  claudeValidation.summary.url = TARGET_URL;
  claudeValidation.summary.timestamp = new Date().toISOString();
  claudeValidation.summary.total_raw_events = allRawEvents.length;

  // Aggregate test pass/fail counts
  let passed = 0, failed = 0, total = 0;
  for (const flow of flowResults) {
    for (const r of flow.test_results) {
      total++;
      if (r.status === 'pass') passed++;
      else failed++;
    }
  }

  const report = {
    summary: {
      url: TARGET_URL,
      timestamp: new Date().toISOString(),
      total_tests: total,
      passed,
      failed,
    },
    flows: flowResults,
    claude_validation: claudeValidation,
  };

  // Save outputs
  const outputDir = path.join(__dirname, '..', 'outputs');
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  fs.writeFileSync(RUN_REPORT_PATH, JSON.stringify(report, null, 2), 'utf-8');
  console.log(`Report saved → outputs/run-report.json`);

  fs.writeFileSync(RUN_RAW_PATH, JSON.stringify(allRawEvents, null, 2), 'utf-8');
  console.log(`Raw events saved → outputs/run-raw-events.json`);

  // Generate HTML and open
  const html = generateRunHTML(report);
  fs.writeFileSync(RUN_HTML_PATH, html, 'utf-8');
  console.log(`HTML report saved → outputs/run-report.html`);

  const { exec } = require('child_process');
  exec(`start "" "${RUN_HTML_PATH}"`);
  console.log('Opening report in browser...');

  printSummary(report);
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
