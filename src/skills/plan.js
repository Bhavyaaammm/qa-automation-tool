require('dotenv').config();
const fs = require('fs');
const path = require('path');
// const Anthropic = require('@anthropic-ai/sdk');
const { callLLM } = require('../llm');

const OUTPUT_PATH = path.join(__dirname, '..', '..', 'outputs', 'test-cases.json');

async function plan(productSummary, instruction) {
  if (!productSummary) throw new Error('productSummary is required');

  // const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  const prompt = `You are a senior QA engineer. Based on this product summary and test instruction, generate comprehensive test cases.

Product summary:
${JSON.stringify(productSummary, null, 2)}

Test instruction: ${instruction || 'Full QA coverage'}

Generate test cases covering ALL of these types:
- functional: core user flows working correctly
- negative: what happens with bad input or wrong actions
- edge_case: boundary conditions, empty states, rapid clicks
- analytics: GA4 events that should fire and what params they need
- api: network calls that should succeed with correct response structure
- visual: UI elements that should be present and correct
- accessibility: a11y requirements

Return JSON only, no markdown:
[
  {
    "id": "TC001",
    "title": "",
    "type": "functional|negative|edge_case|analytics|api|visual|accessibility",
    "priority": "high|medium|low",
    "flow": "",
    "screen": "",
    "steps": [],
    "expected_result": "",
    "event_to_check": null,
    "api_to_check": null,
    "automated": true
  }
]

Rules:
- automated: true if Playwright can do it without human interaction
- automated: false if it needs a human to click a specific thing
- Generate at least 30 test cases
- Be specific to the actual product, not generic`;

  console.log('Generating test cases...');

  const raw = await callLLM(prompt, { maxTokens: 8192, tier: 'fast' });

  // const msg = await client.messages.create({
  //   model: 'claude-haiku-4-5-20251001',
  //   max_tokens: 8192,
  //   messages: [{ role: 'user', content: prompt }],
  // });
  // const raw = msg.content[0].text.trim();

  const jsonMatch = raw.match(/\[[\s\S]*\]/);
  if (!jsonMatch) {
    throw new Error(`LLM returned non-JSON response:\n${raw}`);
  }

  const testCases = JSON.parse(jsonMatch[0]);

  if (!Array.isArray(testCases)) {
    throw new Error('Expected a JSON array of test cases');
  }

  // Save
  const outputDir = path.dirname(OUTPUT_PATH);
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(testCases, null, 2), 'utf-8');

  // Print summary by type
  const counts = {};
  for (const tc of testCases) {
    counts[tc.type] = (counts[tc.type] || 0) + 1;
  }

  console.log(`\nGenerated ${testCases.length} test cases → outputs/test-cases.json`);
  console.log('Breakdown by type:');
  for (const [type, count] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${type.padEnd(16)} ${count}`);
  }

  return testCases;
}

module.exports = { plan };
