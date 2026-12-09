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

import { consentFormAction } from '../src/auth.js';

test("consent CSP form-action allows exactly the client's redirect origin (Chrome applies it to the post-submit redirect)", () => {
  assert.equal(consentFormAction('https://chatgpt.com/connector_platform_oauth_redirect'), "form-action 'self' https://chatgpt.com");
  assert.equal(consentFormAction('https://fleet.lfkdsk.org/chat/switchboard/callback'), "form-action 'self' https://fleet.lfkdsk.org");
  assert.equal(consentFormAction('http://127.0.0.1:6274/oauth/callback'), "form-action 'self' http://127.0.0.1:6274");
  assert.equal(consentFormAction('http://evil.example/cb'), "form-action 'self'");      // plain http off-loopback: no
  assert.equal(consentFormAction("https://a.example/x'; script-src *"), "form-action 'self' https://a.example");
  assert.equal(consentFormAction('not a url'), "form-action 'self'");
});
