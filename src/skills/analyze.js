require('dotenv').config();
const fs = require('fs');
const path = require('path');
// const Anthropic = require('@anthropic-ai/sdk');
const { callLLM } = require('../llm');

const OUTPUT_PATH = path.join(__dirname, '..', '..', 'outputs', 'analysis.json');

// ---------------------------------------------------------------------------
// Deduplicate GA4 events by event name
// ---------------------------------------------------------------------------

function deduplicateEvents(ga4Events) {
  const map = {};
  for (const ev of ga4Events) {
    const name = ev.eventName || (ev.params && ev.params['en']);
    if (!name) continue;
    if (!map[name]) {
      map[name] = { eventName: name, params: ev.params, times_fired: 0 };
    }
    map[name].times_fired++;
  }
  return Object.values(map);
}

// ---------------------------------------------------------------------------
// Filter API calls — keep only relevant ones
// ---------------------------------------------------------------------------

function filterAPICalls(apiCalls) {
  const skipDomains = ['clarity.ms', 'cloudfront.net', 'amplifyapp.com'];

  return (apiCalls || []).filter((call) => {
    const url = (call.url || '').toLowerCase();

    // Skip noisy domains
    if (skipDomains.some((d) => url.includes(d))) return false;

    // Skip Next.js RSC calls
    if (url.includes('_rsc') || url.includes('__rsc')) return false;

    // Keep: bankkaro.com domain calls always
    if (url.includes('bankkaro.com')) return true;

    // Keep: any non-200/204 status (errors worth reporting)
    if (call.status !== 200 && call.status !== 204) return true;

    // Drop everything else (analytics noise, CDN, etc.)
    return false;
  });
}

// ---------------------------------------------------------------------------
// Robust JSON extraction
// ---------------------------------------------------------------------------

function extractJSON(rawText) {
  // Try direct parse first
  try {
    return JSON.parse(rawText);
  } catch {}

  // Try extracting the outermost {...}
  const match = rawText.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      return JSON.parse(match[0]);
    } catch {}
  }

  throw new Error(`Could not extract valid JSON from Claude response:\n${rawText.slice(0, 500)}`);
}

// ---------------------------------------------------------------------------
// Main exported function
// ---------------------------------------------------------------------------

async function analyze(capturedData, testCases, productSummary) {
  if (!capturedData) throw new Error('capturedData is required');
  if (!testCases) throw new Error('testCases is required');
  if (!productSummary) throw new Error('productSummary is required');

  // const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  const dedupedEvents = deduplicateEvents(capturedData.ga4_events || []);
  const filteredAPIs = filterAPICalls(capturedData.api_calls);
  const manualCases = testCases.filter((tc) => tc.automated === false);

  console.log(`  GA4 events: ${(capturedData.ga4_events || []).length} raw → ${dedupedEvents.length} unique`);
  console.log(`  API calls:  ${(capturedData.api_calls || []).length} raw → ${filteredAPIs.length} relevant`);

  const prompt = `You are a senior QA engineer reviewing test results for a web product.

Product: ${productSummary.product_name}
URL tested: ${capturedData.url}

CAPTURED GA4 EVENTS:
${JSON.stringify(dedupedEvents, null, 2)}

CAPTURED API CALLS:
${JSON.stringify(filteredAPIs, null, 2)}

CONSOLE ERRORS:
${JSON.stringify(capturedData.console_errors || [], null, 2)}

TEST CASES:
${JSON.stringify(manualCases, null, 2)}

Analyze all of this and return JSON only, no markdown:
{
  "overall_score": 0-100,
  "overall_status": "pass|fail|warning",
  "bugs": [
    {
      "severity": "critical|high|medium|low",
      "title": "",
      "description": "",
      "evidence": "",
      "recommendation": ""
    }
  ],
  "ga4_validation": [
    {
      "event_name": "",
      "status": "pass|fail|warning",
      "times_fired": 0,
      "issues": [],
      "note": ""
    }
  ],
  "api_validation": [
    {
      "url": "",
      "method": "",
      "status_code": 0,
      "status": "pass|fail",
      "issues": []
    }
  ],
  "console_errors_summary": {
    "count": 0,
    "critical": [],
    "warnings": []
  },
  "test_case_results": [
    {
      "id": "",
      "title": "",
      "status": "pass|fail|skip",
      "reason": ""
    }
  ],
  "recommendations": []
}

Rules:
- Be specific, reference actual data from what was captured
- Flag any ep.vendor that is empty string as a critical bug
- Flag any API call returning non-200 as a bug
- Flag console errors as bugs
- Flag events firing more than twice as potential duplicate firing issue
- For test cases that needed manual execution, mark as skip if no evidence they were tested

IMPORTANT: Write all bug titles, descriptions, evidence, and recommendations in simple plain English that a non-technical product manager can understand. Avoid technical jargon. Instead of "ep.vendor is empty string", say "The vendor tracking field is blank on all events — this means we can't tell which partner sent the user". Instead of "duplicate event firing", say "The page view event is firing too many times — this will make our analytics data look inflated and unreliable".`;

  console.log('Analyzing captured data...');

  const raw = await callLLM(prompt, { maxTokens: 8000, tier: 'default' });

  // const msg = await client.messages.create({
  //   model: 'claude-sonnet-4-6',
  //   max_tokens: 8000,
  //   messages: [{ role: 'user', content: prompt }],
  // });
  // const raw = msg.content[0].text.trim();

  const analysis = extractJSON(raw);

  // Save
  const outputDir = path.dirname(OUTPUT_PATH);
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(analysis, null, 2), 'utf-8');

  // Print summary
  const bugs = analysis.bugs || [];
  const bugCounts = {};
  for (const b of bugs) {
    bugCounts[b.severity] = (bugCounts[b.severity] || 0) + 1;
  }
  const bugLine = ['critical', 'high', 'medium', 'low']
    .filter((s) => bugCounts[s])
    .map((s) => `${bugCounts[s]} ${s}`)
    .join(', ') || 'none';

  const ga4 = analysis.ga4_validation || [];
  const ga4Pass = ga4.filter((v) => v.status === 'pass').length;
  const ga4Fail = ga4.filter((v) => v.status === 'fail').length;

  const apis = analysis.api_validation || [];
  const apiPass = apis.filter((v) => v.status === 'pass').length;
  const apiFail = apis.filter((v) => v.status === 'fail').length;

  console.log(`\n  Analysis complete`);
  console.log(`  Score: ${analysis.overall_score}/100`);
  console.log(`  Bugs: ${bugLine}`);
  console.log(`  GA4: ${ga4Pass} pass, ${ga4Fail} fail`);
  console.log(`  APIs: ${apiPass} pass, ${apiFail} fail`);
  console.log(`  Saved → outputs/analysis.json\n`);

  return analysis;
}

module.exports = { analyze };
