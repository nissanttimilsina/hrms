import './helpers/env.js';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { aiChat, resetLiveModel } from '../src/services/ai/assistant.js';

const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body });

describe('AI model fallback', () => {
  beforeEach(() => { resetLiveModel(); Object.assign(process.env, { AI_API_KEY: 'k', AI_BASE_URL: 'https://ai.test/v1', AI_MODEL: 'llama-3.3-70b-versatile' }); });

  it('switches to an available model when the configured one is retired, and remembers it', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      calls.push([url, body?.model]);
      if (url.endsWith('/models')) return json(200, { data: [{ id: 'whisper-large-v3' }, { id: 'qwen/qwen3.6-27b' }, { id: 'openai/gpt-oss-120b' }] });
      if (body.model === 'llama-3.3-70b-versatile') return json(404, { error: { message: 'The model `llama-3.3-70b-versatile` does not exist', code: 'model_not_found' } });
      return json(200, { choices: [{ message: { content: 'ok' } }], model: body.model, effort: body.reasoning_effort });
    };
    const r = await aiChat({ messages: [] }, { fetchImpl });
    assert.equal(r.ok, true);
    const out = await r.json();
    assert.equal(out.model, 'openai/gpt-oss-120b');
    assert.equal(out.effort, 'low');
    await aiChat({ messages: [] }, { fetchImpl });
    assert.equal(calls.filter(([u]) => u.endsWith('/models')).length, 1, 'looked up once');
    assert.equal(calls.at(-1)[1], 'openai/gpt-oss-120b', 'remembered');
  });

  it('passes other errors through', async () => {
    const r = await aiChat({ messages: [] }, { fetchImpl: async () => json(429, { error: { message: 'rate limit' } }) });
    assert.equal(r.status, 429);
  });
});
