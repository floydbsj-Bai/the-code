import assert from 'node:assert/strict';
import test from 'node:test';
import { isOfficialEndpoint, resolveEngineBrand } from '../ui-src/lib/engine-brand.js';

test('engine brand uses gray relay icon for custom relay endpoints', () => {
  const brand = resolveEngineBrand({
    settings: { baseUrl: 'https://relay.example.com/v1', model: 'gpt-6.2-sol' },
  });
  assert.equal(brand.engineId, 'codex');
  assert.equal(brand.iconId, 'i-engine-codex');
  assert.equal(brand.channelType, 'relay');
  assert.equal(brand.isRelay, true);
  assert.match(brand.tooltip, /中转站/);
});

test('engine brand switches to official black icon for official OpenAI endpoints or official authMode', () => {
  assert.equal(isOfficialEndpoint('https://api.openai.com/v1', ['openai.com']), true);
  assert.equal(isOfficialEndpoint('https://chatgpt.com/backend-api/codex', ['chatgpt.com']), true);
  assert.equal(isOfficialEndpoint('https://not-openai.com/v1', ['openai.com']), false);

  const byUrl = resolveEngineBrand({
    settings: { baseUrl: 'https://api.openai.com/v1' },
  });
  assert.equal(byUrl.channelType, 'official');
  assert.equal(byUrl.isRelay, false);
  assert.match(byUrl.tooltip, /官方/);

  const byMode = resolveEngineBrand({
    settings: { baseUrl: 'https://custom.local/v1', authMode: 'official' },
  });
  assert.equal(byMode.channelType, 'official');
  assert.equal(byMode.isRelay, false);
});

test('engine brand defaults safely to Codex relay when state is missing or malformed', () => {
  const empty = resolveEngineBrand(null);
  assert.equal(empty.engineId, 'codex');
  assert.equal(empty.isRelay, true);

  const badUrl = resolveEngineBrand({ settings: { baseUrl: 'not a url' } });
  assert.equal(badUrl.isRelay, true);
});
