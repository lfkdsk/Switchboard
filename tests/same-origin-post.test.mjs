import test from 'node:test';
import assert from 'node:assert/strict';
import { sameOriginPost } from '../src/auth.js';

const req = (headers) => new Request('https://shell.lfkdsk.org/oauth/authorize', { method: 'POST', headers });

test('same-origin consent POST is accepted with a real Origin', () => {
  assert.equal(sameOriginPost(req({ origin: 'https://shell.lfkdsk.org' })), true);
});

test('Origin: null from a no-referrer page is accepted only when the browser says same-origin', () => {
  // What Chrome/Safari send for a form POST from a page with Referrer-Policy: no-referrer.
  assert.equal(sameOriginPost(req({ origin: 'null', 'sec-fetch-site': 'same-origin' })), true);
  assert.equal(sameOriginPost(req({ origin: 'null', 'sec-fetch-site': 'cross-site' })), false);
  assert.equal(sameOriginPost(req({ origin: 'null' })), false);
});

test('foreign or missing Origin is rejected', () => {
  assert.equal(sameOriginPost(req({ origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' })), false);
  assert.equal(sameOriginPost(req({})), false);
});
