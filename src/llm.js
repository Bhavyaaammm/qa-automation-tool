require('dotenv').config();
const Anthropic = require('@anthropic-ai/sdk');
const OpenAI = require('openai');

const PROVIDER = (process.env.LLM_PROVIDER || 'openai').toLowerCase();

// Model mapping
const MODELS = {
  anthropic: {
    fast: 'claude-haiku-4-5-20251001',
    default: 'claude-sonnet-4-6',
    vision: 'claude-sonnet-4-6',
  },
  openai: {
    fast: 'gpt-4o-mini',
    default: 'gpt-4o',
    vision: 'gpt-4o',
  },
};

// Lazy-init clients
let anthropicClient = null;
let openaiClient = null;

function getAnthropicClient() {
  if (!anthropicClient) anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return anthropicClient;
}

function getOpenAIClient() {
  if (!openaiClient) openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return openaiClient;
}

// ---------------------------------------------------------------------------
// callLLM — text-only prompt, returns response text
// ---------------------------------------------------------------------------

async function callLLM(prompt, { maxTokens = 4096, tier = 'default' } = {}) {
  const model = MODELS[PROVIDER]?.[tier] || MODELS[PROVIDER]?.default;

  if (PROVIDER === 'anthropic') {
    const client = getAnthropicClient();
    const msg = await client.messages.create({
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }],
    });
    return msg.content[0].text.trim();
  }

  // OpenAI
  const client = getOpenAIClient();
  const res = await client.chat.completions.create({
    model,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: prompt }],
  });
  return res.choices[0].message.content.trim();
}

// ---------------------------------------------------------------------------
// callLLMVision — prompt with base64 image, returns response text
// ---------------------------------------------------------------------------

async function callLLMVision(base64, prompt, { maxTokens = 500 } = {}) {
  const model = MODELS[PROVIDER]?.vision;

  if (PROVIDER === 'anthropic') {
    const client = getAnthropicClient();
    const msg = await client.messages.create({
      model,
      max_tokens: maxTokens,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } },
          { type: 'text', text: prompt },
        ],
      }],
    });
    return msg.content[0].text.trim();
  }

  // OpenAI
  const client = getOpenAIClient();
  const res = await client.chat.completions.create({
    model,
    max_tokens: maxTokens,
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } },
        { type: 'text', text: prompt },
      ],
    }],
  });
  return res.choices[0].message.content.trim();
}

console.log(`[LLM] Provider: ${PROVIDER}, models: ${JSON.stringify(MODELS[PROVIDER])}`);

module.exports = { callLLM, callLLMVision, PROVIDER };
