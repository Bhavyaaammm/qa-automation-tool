require('dotenv').config();
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
// const Anthropic = require('@anthropic-ai/sdk');
const { callLLM } = require('../llm');

const SCREENSHOTS_DIR = path.join(__dirname, '..', '..', 'outputs', 'screenshots');
const OUTPUT_PATH = path.join(__dirname, '..', '..', 'outputs', 'product-summary.json');

// ---------------------------------------------------------------------------
// Scrape the target URL and up to 4 internal links
// ---------------------------------------------------------------------------

async function scrapePages(url) {
  console.log('Scraping...');

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();

  if (!fs.existsSync(SCREENSHOTS_DIR)) {
    fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  }

  const scrapedPages = [];

  // Helper: visit a URL, extract text + screenshot
  async function visitPage(targetUrl, label) {
    try {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForTimeout(3000);

      const text = await page.evaluate(() => document.body.innerText);
      const screenshotFile = `${label}.png`;
      const screenshotPath = path.join(SCREENSHOTS_DIR, screenshotFile);
      await page.screenshot({ path: screenshotPath, fullPage: true });

      console.log(`  Scraped: ${targetUrl} → ${screenshotFile}`);
      scrapedPages.push({ url: targetUrl, text, screenshot: screenshotFile });
    } catch (err) {
      console.log(`  Failed to scrape ${targetUrl}: ${err.message}`);
    }
  }

  // 1. Visit homepage
  await visitPage(url, 'homepage');

  // 2. Extract internal links from the homepage
  let internalLinks = [];
  try {
    const baseHost = new URL(url).host;
    internalLinks = await page.evaluate((host) => {
      const anchors = Array.from(document.querySelectorAll('a[href]'));
      const seen = new Set();
      const links = [];
      for (const a of anchors) {
        try {
          const u = new URL(a.href);
          if (u.host === host && !seen.has(u.pathname) && u.pathname !== '/' && u.pathname !== '') {
            seen.add(u.pathname);
            links.push(a.href);
          }
        } catch {}
      }
      return links;
    }, baseHost);
  } catch {}

  // 3. Visit up to 4 internal links
  const toVisit = internalLinks.slice(0, 4);
  for (let i = 0; i < toVisit.length; i++) {
    await visitPage(toVisit[i], `page-${i + 1}`);
  }

  await browser.close();
  console.log(`Scraping done. ${scrapedPages.length} page(s) scraped.`);
  return scrapedPages;
}

// ---------------------------------------------------------------------------
// Analyze with Claude
// ---------------------------------------------------------------------------

async function analyzeWithLLM(contextString) {
  console.log('Analyzing...');

  const prompt = `You are a QA engineer analyzing a web product. Based on the following content, provide a structured product summary.

Return JSON only, no markdown:
{
  "product_name": "",
  "description": "",
  "flows": [{ "name": "", "description": "", "screens": [] }],
  "key_features": [],
  "events_likely": [],
  "apis_likely": [],
  "test_focus": ""
}

Content:
${contextString}`;

  const raw = await callLLM(prompt, { maxTokens: 2000, tier: 'fast' });

  // const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  // const msg = await client.messages.create({
  //   model: 'claude-haiku-4-5-20251001',
  //   max_tokens: 2000,
  //   messages: [{ role: 'user', content: prompt }],
  // });
  // const raw = msg.content[0].text.trim();

  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(`LLM returned non-JSON response:\n${raw}`);
  }

  return JSON.parse(jsonMatch[0]);
}

// ---------------------------------------------------------------------------
// Main exported function
// ---------------------------------------------------------------------------

async function understand(inputs) {
  const { url, instruction, prdText, figmaUrl, figmaApiKey } = inputs;

  if (!url) throw new Error('url is required');

  // 1. Scrape pages
  const scrapedPages = await scrapePages(url);

  // 2. Build context string
  const scrapedText = scrapedPages
    .map((p) => `--- Page: ${p.url} ---\n${p.text.slice(0, 3000)}`)
    .join('\n\n');

  const parts = [];
  parts.push(`User instruction: ${instruction || 'General QA testing'}`);
  parts.push(`\nScraped content:\n${scrapedText}`);
  if (prdText) parts.push(`\nPRD:\n${prdText.slice(0, 4000)}`);
  if (figmaUrl) parts.push(`\nFigma URL (for reference): ${figmaUrl}`);

  const contextString = parts.join('\n');

  // 3. Send to LLM
  const summary = await analyzeWithLLM(contextString);

  // 4. Save output
  const outputDir = path.dirname(OUTPUT_PATH);
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(summary, null, 2), 'utf-8');

  console.log('Done.');
  console.log(`Product summary saved → outputs/product-summary.json`);
  console.log(`Product: ${summary.product_name}`);
  console.log(`Flows: ${summary.flows.map((f) => f.name).join(', ')}`);

  return summary;
}

module.exports = { understand };
