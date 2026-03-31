require('dotenv').config();
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { understand } = require('./skills/understand');
const { plan } = require('./skills/plan');
const { capture } = require('./skills/capture');
// const { navigate } = require('./skills/navigate');
const { analyze } = require('./skills/analyze');
const { report } = require('./skills/report');

const OUTPUTS = {
  summary: path.join(__dirname, '..', 'outputs', 'product-summary.json'),
  testCases: path.join(__dirname, '..', 'outputs', 'test-cases.json'),
  captured: path.join(__dirname, '..', 'outputs', 'captured.json'),
};

// ---------------------------------------------------------------------------
// Parse CLI args: --url, --test, --prd, --figma, --skip-capture
// ---------------------------------------------------------------------------

function parseArgs() {
  const args = process.argv.slice(2);
  const parsed = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--url' && args[i + 1]) parsed.url = args[++i];
    else if (args[i] === '--test' && args[i + 1]) parsed.instruction = args[++i];
    else if (args[i] === '--prd' && args[i + 1]) parsed.prdPath = args[++i];
    else if (args[i] === '--figma' && args[i + 1]) parsed.figmaUrl = args[++i];
    else if (args[i] === '--skip-capture') parsed.skipCapture = true;
    else if (!parsed.url && !args[i].startsWith('--')) parsed.url = args[i];
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Readline prompt helper
// ---------------------------------------------------------------------------

function ask(rl, question) {
  return new Promise((resolve) => {
    rl.question(question, (answer) => resolve(answer.trim()));
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const dbl = '═'.repeat(42);

  console.log(`\n${dbl}`);
  console.log('  great.cards QA Tool');
  console.log(dbl);

  const cliArgs = parseArgs();
  let url, instruction, prdPath, figmaUrl;

  if (cliArgs.url) {
    // CLI mode — use args, prompt only for missing required fields
    url = cliArgs.url;
    instruction = cliArgs.instruction || 'Full QA coverage';
    prdPath = cliArgs.prdPath || '';
    figmaUrl = cliArgs.figmaUrl || '';
    console.log(`\n  URL:         ${url}`);
    console.log(`  Instruction: ${instruction}`);
    if (prdPath) console.log(`  PRD:         ${prdPath}`);
    if (figmaUrl) console.log(`  Figma:       ${figmaUrl}`);
  } else {
    // Interactive mode
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    url = await ask(rl, '\n? Target URL: ');
    instruction = await ask(rl, '? What to test (describe the flows): ');
    prdPath = await ask(rl, '? PRD file path (optional, press enter to skip): ');
    figmaUrl = await ask(rl, '? Figma URL (optional, press enter to skip): ');
    rl.close();
  }

  if (!url) {
    console.error('Error: Target URL is required.');
    process.exit(1);
  }

  let prdText = null;
  if (prdPath) {
    if (!fs.existsSync(prdPath)) {
      console.error(`Error: PRD file not found: ${prdPath}`);
      process.exit(1);
    }
    prdText = fs.readFileSync(prdPath, 'utf-8');
  }

  const skipCapture = cliArgs.skipCapture || false;
  let productSummary, testCases, capturedData;

  if (skipCapture) {
    // Load existing outputs from previous run
    console.log('\n  --skip-capture: loading existing data from outputs/\n');

    if (!fs.existsSync(OUTPUTS.summary)) throw new Error('outputs/product-summary.json not found — run without --skip-capture first');
    if (!fs.existsSync(OUTPUTS.testCases)) throw new Error('outputs/test-cases.json not found — run without --skip-capture first');
    if (!fs.existsSync(OUTPUTS.captured)) throw new Error('outputs/captured.json not found — run without --skip-capture first');

    productSummary = JSON.parse(fs.readFileSync(OUTPUTS.summary, 'utf-8'));
    testCases = JSON.parse(fs.readFileSync(OUTPUTS.testCases, 'utf-8'));
    capturedData = JSON.parse(fs.readFileSync(OUTPUTS.captured, 'utf-8'));

    console.log(`  Product:    ${productSummary.product_name}`);
    console.log(`  Test cases: ${testCases.length}`);
    console.log(`  GA4 events: ${(capturedData.ga4_events || []).length}`);
    console.log(`  API calls:  ${(capturedData.api_calls || []).length}`);
  } else {
    // ── Step 1 ───────────────────────────────────────────────────────────
    console.log('\n[1/5] Understanding the product...');
    productSummary = await understand({
      url,
      instruction,
      prdText,
      figmaUrl: figmaUrl || null,
      figmaApiKey: process.env.FIGMA_API_KEY || null,
    });

    // ── Step 2 ───────────────────────────────────────────────────────────
    console.log('\n[2/5] Generating test cases...');
    testCases = await plan(productSummary, instruction);

    // ── Step 3 ───────────────────────────────────────────────────────────
    console.log('\n[3/5] Starting capture session...');
    capturedData = await capture(url, testCases);
  }

  // ── Step 4 (navigate) — commented out for now ──────────────────────────
  // console.log('\n[4/6] Running automated flow tests...');
  // const { navigate } = require('./skills/navigate');
  // const navResults = await navigate(url, testCases, capturedData.ga4_events);

  // ── Step 4 ─────────────────────────────────────────────────────────────
  console.log('\n[4/5] Analyzing results...');
  const analysis = await analyze(capturedData, testCases, productSummary);

  // ── Step 5 ─────────────────────────────────────────────────────────────
  console.log('\n[5/5] Generating report...');
  const reportPath = await report(analysis, capturedData, productSummary, testCases);

  // ── Final summary ──────────────────────────────────────────────────────
  const bugs = analysis.bugs || [];
  const bugCounts = {};
  for (const b of bugs) bugCounts[b.severity] = (bugCounts[b.severity] || 0) + 1;
  const bugLine = ['critical', 'high', 'medium', 'low']
    .filter((s) => bugCounts[s])
    .map((s) => `${bugCounts[s]} ${s}`)
    .join(', ') || 'none';

  const ga4 = analysis.ga4_validation || [];
  const ga4Pass = ga4.filter((v) => v.status === 'pass').length;

  const apis = analysis.api_validation || [];
  const apiPass = apis.filter((v) => v.status === 'pass').length;

  console.log(`\n${dbl}`);
  console.log('  QA SESSION COMPLETE');
  console.log(dbl);
  console.log(`  Score      : ${analysis.overall_score || 0}/100`);
  console.log(`  Bugs       : ${bugLine}`);
  console.log(`  GA4 Events : ${ga4.length} captured, ${ga4Pass} passed`);
  console.log(`  API Calls  : ${apis.length} captured, ${apiPass} passed`);
  console.log(`  Report     : ${reportPath}`);
  console.log(dbl);
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exit(1);
});
