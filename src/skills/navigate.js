require('dotenv').config();
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
// const Anthropic = require('@anthropic-ai/sdk');
const { callLLMVision } = require('../llm');

// const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const OUTPUT_PATH = path.join(__dirname, '..', '..', 'outputs', 'navigation-results.json');
const SCREENSHOTS_DIR = path.join(__dirname, '..', '..', 'outputs', 'screenshots');

// const VISION_MODEL = 'claude-sonnet-4-6';
const MAX_TEST_CASES = 10; // cap to avoid rate limits
const MIN_CALL_INTERVAL_MS = 3000; // minimum ms between API calls

// ---------------------------------------------------------------------------
// Rate limiter — enforces minimum interval + retries on 429
// ---------------------------------------------------------------------------

let lastCallTime = 0;

async function rateLimitedCall(fn) {
  const now = Date.now();
  const elapsed = now - lastCallTime;
  if (elapsed < MIN_CALL_INTERVAL_MS) {
    await new Promise((r) => setTimeout(r, MIN_CALL_INTERVAL_MS - elapsed));
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      lastCallTime = Date.now();
      return await fn();
    } catch (err) {
      const is429 = err.message && err.message.includes('429');
      if (is429 && attempt < 3) {
        const wait = attempt * 15000; // 15s, 30s
        console.log(`      [rate limit] waiting ${wait / 1000}s before retry...`);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// GA4 parsing helpers (same as capture.js)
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

function isSkippableUrl(urlStr) {
  const skip = [
    'google-analytics.com', 'analytics.google.com', 'googletagmanager.com',
    'fonts.googleapis.com', 'fonts.gstatic.com', 'gstatic.com',
    'facebook.net', 'doubleclick.net', 'clarity.ms',
  ];
  const skipExt = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.woff', '.woff2', '.ttf', '.css', '.js', '.map'];
  const lower = urlStr.toLowerCase();
  if (skip.some((s) => lower.includes(s))) return true;
  if (skipExt.some((ext) => lower.split('?')[0].endsWith(ext))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Robust JSON extraction
// ---------------------------------------------------------------------------

function extractJSON(rawText) {
  try { return JSON.parse(rawText); } catch {}
  const match = rawText.match(/\{[\s\S]*\}/);
  if (match) {
    try { return JSON.parse(match[0]); } catch {}
  }
  return null;
}

// ---------------------------------------------------------------------------
// Vision-based action detection
// ---------------------------------------------------------------------------

async function getActionFromVision(base64, step, expectedResult) {
  const prompt = `You are a QA automation engineer controlling a browser.

Current test step: ${step}
Expected result: ${expectedResult}

Look at the screenshot and decide what action to take.
Return JSON only, no markdown:
{
  "action": "click|type|scroll|navigate|wait|verify|skip",
  "x": 0,
  "y": 0,
  "text": "text to type if action is type",
  "url": "url if action is navigate",
  "reason": "why you chose this action",
  "element_description": "what element you are targeting"
}

Rules:
- For click: provide exact x,y coordinates of the center of the element to click
- For type: provide x,y of the input field and the text to type
- For scroll: provide direction (x=0,y=500 to scroll down)
- For navigate: provide the full URL
- For verify: describe what you see and whether it matches expected result
- For skip: use when the step is already done or not applicable
- If the step says "Navigate to X" and you are NOT already on that page, use action "navigate" with the full URL. Never use "verify" for navigation steps.
- If the step says "Navigate to X" and you ARE already on that page, use action "wait" with ms=1000.`;

  const text = await rateLimitedCall(() => callLLMVision(base64, prompt, { maxTokens: 500 }));

  // const msg = await rateLimitedCall(() => client.messages.create({
  //   model: VISION_MODEL,
  //   max_tokens: 500,
  //   messages: [{
  //     role: 'user',
  //     content: [
  //       { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } },
  //       { type: 'text', text: prompt },
  //     ],
  //   }],
  // }));
  // const text = msg.content[0].text.trim();

  const result = extractJSON(text);
  return result || { action: 'skip', reason: 'Could not parse response' };
}

// ---------------------------------------------------------------------------
// Execute a browser action
// ---------------------------------------------------------------------------

async function executeAction(page, action) {
  switch (action.action) {
    case 'click':
      await page.mouse.click(action.x, action.y);
      break;
    case 'type':
      await page.mouse.click(action.x, action.y);
      await page.keyboard.type(action.text || '');
      break;
    case 'scroll':
      await page.mouse.wheel(action.x || 0, action.y || 500);
      break;
    case 'navigate':
      await page.goto(action.url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      break;
    case 'wait':
      await page.waitForTimeout(action.ms || 2000);
      break;
    case 'verify':
    case 'skip':
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Vision-based result verification
// ---------------------------------------------------------------------------

async function verifyResult(base64, step, expectedResult) {
  const prompt = `Test step: ${step}
Expected result: ${expectedResult}

Look at this screenshot. Did the step succeed?
Return JSON only:
{
  "passed": true|false,
  "confidence": "high|medium|low",
  "what_you_see": "describe what is visible",
  "reason": "why pass or fail"
}`;

  const text = await rateLimitedCall(() => callLLMVision(base64, prompt, { maxTokens: 300 }));

  // const msg = await rateLimitedCall(() => client.messages.create({
  //   model: VISION_MODEL,
  //   max_tokens: 300,
  //   messages: [{
  //     role: 'user',
  //     content: [
  //       { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } },
  //       { type: 'text', text: prompt },
  //     ],
  //   }],
  // }));
  // const text = msg.content[0].text.trim();

  const result = extractJSON(text);
  return result || { passed: false, reason: 'Could not verify' };
}

// ---------------------------------------------------------------------------
// Run a single test case
// ---------------------------------------------------------------------------

async function runTestCase(page, tc, capturedEvents, capturedAPICalls) {
  console.log(`\n  Running ${tc.id}: ${tc.title}`);

  const stepResults = [];
  const eventsBeforeCount = capturedEvents.length;
  const apisBeforeCount = capturedAPICalls.length;

  for (let i = 0; i < tc.steps.length; i++) {
    const step = tc.steps[i];

    // Step A: take screenshot
    const screenshotBuffer = await page.screenshot();
    const base64 = screenshotBuffer.toString('base64');

    // Step B: ask Claude what to do
    let action;
    try {
      action = await getActionFromVision(base64, step, tc.expected_result);
    } catch (err) {
      action = { action: 'skip', reason: `Vision error: ${err.message}` };
    }

    // Step C: execute the action
    let execError = null;
    try {
      await executeAction(page, action);
    } catch (err) {
      execError = err.message;
    }

    // Step D: wait and take another screenshot
    await page.waitForTimeout(1500);

    // Step E: verify the result
    let verification;
    try {
      const afterBuffer = await page.screenshot();
      const afterBase64 = afterBuffer.toString('base64');
      verification = await verifyResult(afterBase64, step, tc.expected_result);
    } catch (err) {
      verification = { passed: false, reason: `Verification error: ${err.message}` };
    }

    const stepStatus = execError
      ? 'fail'
      : action.action === 'verify'
        ? (verification.passed ? 'pass' : 'fail')
        : action.action === 'skip'
          ? 'skip'
          : verification.passed ? 'pass' : 'fail';

    // Format action description for logging
    const actionDesc = action.action === 'click' ? `clicking (${action.x}, ${action.y}) ${action.element_description || ''}`
      : action.action === 'type' ? `typing "${(action.text || '').slice(0, 20)}" at (${action.x}, ${action.y})`
      : action.action === 'scroll' ? `scrolling (${action.x || 0}, ${action.y || 500})`
      : action.action === 'navigate' ? `navigating to ${(action.url || '').slice(0, 50)}`
      : action.action === 'verify' ? `verifying — ${(action.reason || '').slice(0, 50)}`
      : action.reason || action.action;

    const icon = stepStatus === 'pass' ? '✓' : stepStatus === 'skip' ? '~' : '✗';
    console.log(`    Step ${i + 1}: ${step.slice(0, 50)} → ${actionDesc} → ${icon} ${stepStatus}`);
    if (execError) console.log(`      Error: ${execError}`);

    stepResults.push({
      step,
      action,
      verification,
      status: stepStatus,
      error: execError,
    });
  }

  // Determine overall test status
  const hasAnyFail = stepResults.some((s) => s.status === 'fail');
  const allSkipped = stepResults.every((s) => s.action && s.action.action === 'skip');
  const overallStatus = allSkipped ? 'skip' : hasAnyFail ? 'fail' : 'pass';

  // Collect events/APIs captured during this test case
  const eventsDuringTC = capturedEvents.slice(eventsBeforeCount);
  const apisDuringTC = capturedAPICalls.slice(apisBeforeCount);

  const badge = overallStatus === 'pass' ? '✓ PASS' : overallStatus === 'skip' ? '~ SKIP' : '✗ FAIL';
  console.log(`  ${tc.id}: ${badge}`);

  return {
    id: tc.id,
    title: tc.title,
    status: overallStatus,
    steps: stepResults,
    ga4_events_captured: eventsDuringTC.map((e) => e.eventName || e.params?.en),
    api_calls_captured: apisDuringTC.map((a) => ({ method: a.method, url: a.url, status: a.status })),
  };
}

// ---------------------------------------------------------------------------
// Main exported function
// ---------------------------------------------------------------------------

async function navigate(url, testCases, capturedEvents) {
  if (!url) throw new Error('url is required');
  if (!testCases || !Array.isArray(testCases)) throw new Error('testCases array is required');

  let automatedCases = testCases.filter((tc) => tc.automated === true);

  if (automatedCases.length === 0) {
    console.log('  No automated test cases to run.');
    return { url, timestamp: new Date().toISOString(), test_results: [], summary: { total: 0, passed: 0, failed: 0, skipped: 0 } };
  }

  // Cap test cases to avoid excessive API usage
  if (automatedCases.length > MAX_TEST_CASES) {
    console.log(`  ${automatedCases.length} automated tests found — running first ${MAX_TEST_CASES} (high priority)`);
    // Prefer high priority tests
    automatedCases.sort((a, b) => {
      const prio = { high: 0, medium: 1, low: 2 };
      return (prio[a.priority] || 2) - (prio[b.priority] || 2);
    });
    automatedCases = automatedCases.slice(0, MAX_TEST_CASES);
  }

  console.log(`  ${automatedCases.length} automated test case(s) to run`);
  console.log(`  Using model: ${VISION_MODEL} (${MIN_CALL_INTERVAL_MS}ms min interval)\n`);

  if (!fs.existsSync(SCREENSHOTS_DIR)) {
    fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  }

  // Shared capture arrays
  const localCapturedEvents = capturedEvents || [];
  const capturedAPICalls = [];
  const capturedConsoleErrors = [];

  const browser = await chromium.launch({ headless: false });
  let context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  let page = await context.newPage();

  // Setup interceptors on a page
  async function setupInterceptors(pg) {
    await pg.route(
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
            localCapturedEvents.push({ eventName: params['en'], params, timestamp: new Date().toISOString() });
          }
        }
        await route.continue();
      }
    );

    pg.on('response', async (response) => {
      const respUrl = response.url();
      if (isSkippableUrl(respUrl)) return;
      const request = response.request();
      if (request.resourceType() !== 'xhr' && request.resourceType() !== 'fetch') return;

      const entry = { method: request.method(), url: respUrl, status: response.status(), timestamp: new Date().toISOString() };
      try {
        const text = await response.text();
        entry.body = text.length > 500 ? text.slice(0, 500) + '...' : text;
      } catch {}
      capturedAPICalls.push(entry);
    });

    pg.on('console', (msg) => {
      if (msg.type() === 'error') {
        capturedConsoleErrors.push({ text: msg.text(), location: msg.location(), timestamp: new Date().toISOString() });
      }
    });
  }

  await setupInterceptors(page);

  // Navigate to the start URL
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2000);
  } catch (err) {
    console.warn(`  Warning: initial page load: ${err.message}`);
  }

  // Helper: recover page if crashed
  async function ensurePage() {
    try {
      // Test if page is still alive
      await page.evaluate(() => true);
      return;
    } catch {
      // Page is dead — recreate context
      console.log(`    → Recovering browser context...`);
      try { await context.close(); } catch {}
      context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      page = await context.newPage();
      await setupInterceptors(page);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(2000);
      console.log(`    → Recovered`);
    }
  }

  // Run each automated test case
  const testResults = [];
  for (const tc of automatedCases) {
    await ensurePage();

    try {
      const result = await runTestCase(page, tc, localCapturedEvents, capturedAPICalls);
      testResults.push(result);
    } catch (err) {
      console.log(`  ${tc.id}: ✗ CRASH — ${err.message}`);
      testResults.push({
        id: tc.id,
        title: tc.title,
        status: 'fail',
        steps: [],
        ga4_events_captured: [],
        api_calls_captured: [],
        error: err.message,
      });
    }

    // Navigate back to homepage between test cases
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForTimeout(2000);
      console.log(`    → Reset to homepage`);
    } catch (err) {
      console.log(`    → Reset failed: ${err.message}`);
    }

    // Delay between test cases to avoid rate limits
    console.log('    → Waiting 12s before next test case...');
    await new Promise(resolve => setTimeout(resolve, 12000));
  }

  await browser.close();

  // Build results
  const passed = testResults.filter((r) => r.status === 'pass').length;
  const failed = testResults.filter((r) => r.status === 'fail').length;
  const skipped = testResults.filter((r) => r.status === 'skip').length;

  const results = {
    url,
    timestamp: new Date().toISOString(),
    test_results: testResults,
    summary: {
      total: testResults.length,
      passed,
      failed,
      skipped,
    },
  };

  // Save
  const outputDir = path.dirname(OUTPUT_PATH);
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(results, null, 2), 'utf-8');

  console.log(`\n  Navigation results: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  console.log(`  Saved → outputs/navigation-results.json`);

  return results;
}

module.exports = { navigate };
