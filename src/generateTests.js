require('dotenv').config();
const fs = require('fs');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

async function generateTestCases(prdFileName) {
  // Read the PRD file
  const prdPath = path.join(__dirname, '..', 'inputs', 'prd', prdFileName);
  if (!fs.existsSync(prdPath)) {
    throw new Error(`PRD file not found: ${prdPath}`);
  }
  const prdContent = fs.readFileSync(prdPath, 'utf-8');
  console.log(`Read PRD: ${prdFileName} (${prdContent.length} chars)`);

  // Ask Claude to generate test cases
  const prompt = `You are a QA engineer. Based on the following PRD, generate a comprehensive set of test cases as a JSON array.

Each test case must have exactly these fields:
- id: string (e.g. "TC001")
- title: string (short description of what is being tested)
- type: string (one of: "functional", "negative", "edge_case", "analytics", "ui")
- priority: string (one of: "high", "medium", "low")
- flow: string (the user flow being tested, e.g. "browse_filter", "card_detail", "application")
- screen: string (the screen where the test happens, e.g. "CardListScreen", "CardDetailScreen", "ApplicationScreen")
- steps: array of strings (numbered action steps for the tester)
- expected_result: string (what should happen if the feature works correctly)
- event_to_check: string or null (analytics event to verify, e.g. "card_clicked", or null if not applicable)

Return ONLY a valid JSON array with no markdown, no explanation, and no code fences. Start directly with [ and end with ].

PRD:
${prdContent}`;

  console.log('Sending PRD to Claude...');
  const message = await client.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 8192,
    messages: [{ role: 'user', content: prompt }],
  });

  const rawText = message.content[0].text.trim();

  // Parse the JSON response
  let testCases;
  try {
    testCases = JSON.parse(rawText);
  } catch (err) {
    // Claude sometimes wraps output in markdown fences despite instructions; strip them
    const jsonMatch = rawText.match(/\[[\s\S]*\]/);
    if (!jsonMatch) {
      throw new Error(`Could not parse Claude response as JSON.\nRaw response:\n${rawText}`);
    }
    testCases = JSON.parse(jsonMatch[0]);
  }

  if (!Array.isArray(testCases)) {
    throw new Error('Expected a JSON array from Claude but got something else.');
  }

  // Save to outputs/test-cases.json
  const outputDir = path.join(__dirname, '..', 'outputs');
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
  const outputPath = path.join(outputDir, 'test-cases.json');
  fs.writeFileSync(outputPath, JSON.stringify(testCases, null, 2), 'utf-8');

  // Print summary
  console.log(`\nGenerated ${testCases.length} test cases → saved to outputs/test-cases.json`);
  console.log('\nFirst test case:');
  console.log(JSON.stringify(testCases[0], null, 2));

  return testCases;
}

// Entry point — use first CLI arg as filename, default to sample-prd.txt
const prdFileName = process.argv[2] || 'sample-prd.txt';
generateTestCases(prdFileName).catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
