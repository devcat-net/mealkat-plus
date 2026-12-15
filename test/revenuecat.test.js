import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchStore, parseSubscriber } from '../src/revenuecat.js';

const NOW = '2026-12-15T12:00:00.000Z';
const fx = (n) =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/revenuecat-${n}.json`, import.meta.url))
  );

// Regeltabelle V-3 (Messprotokoll): Eingabe-JSON -> Ergebnis.
const table = [
  ['active', true, '2026-12-20T10:00:00.000Z'],
  ['lifetime', true, null],
  ['grace', true, '2026-12-18T10:00:00.000Z'],
  ['expired', false, '2026-12-10T10:00:00.000Z'],
  ['no-entitlement', false, null],
];
for (const [name, active, until] of table) {
  test(`V-3: ${name} -> storeActive ${active}`, () => {
    const got = parseSubscriber(fx(name), NOW);
    assert.equal(got.storeActive, active);
    assert.equal(got.storeUntil, until);
  });
}

test('V-3: storeWillRenew nur ohne Kuendigung und Erstattung', () => {
  assert.equal(parseSubscriber(fx('active'), NOW).storeWillRenew, true);
  assert.equal(parseSubscriber(fx('unsubscribed'), NOW).storeWillRenew, false);
  assert.equal(parseSubscriber(fx('refunded'), NOW).storeWillRenew, false);
});

test('V-3: storeFirstSeenAt = frueheste original_purchase_date ohne erstattete Abos', () => {
  assert.equal(
    parseSubscriber(fx('expired'), NOW).storeFirstSeenAt,
    '2026-12-01T09:00:00.000Z'
  );
  assert.equal(parseSubscriber(fx('refunded'), NOW).storeFirstSeenAt, null);
  assert.equal(parseSubscriber({}, NOW).storeFirstSeenAt, null);
});

const respond = (status, json) => async () => ({
  ok: status < 300,
  status,
  json: async () => json,
});

test('fetchStore: Bearer-Schluessel, URL mit Kunden-ID, Antwort wird geparst', async () => {
  let seen;
  const f = async (url, opts) => {
    seen = { url, opts };
    return { ok: true, status: 200, json: async () => fx('active') };
  };
  const got = await fetchStore(f, 'sk_x', 'user/1', NOW);
  assert.equal(seen.url, 'https://api.revenuecat.com/v1/subscribers/user%2F1');
  assert.equal(seen.opts.headers.Authorization, 'Bearer sk_x');
  assert.equal(got.storeActive, true);
});

test('fetchStore: 404 = unbekannter Kunde = inaktiv', async () => {
  assert.equal(
    (await fetchStore(respond(404), 'sk', 'u', NOW)).storeActive,
    false
  );
});

test('fetchStore: 5xx, Netzfehler, kaputte Antwort, fehlender Schluessel -> SOURCE_UNAVAILABLE', async () => {
  const bad = [
    fetchStore(respond(500), 'sk', 'u', NOW),
    fetchStore(
      async () => {
        throw new Error('net');
      },
      'sk',
      'u',
      NOW
    ),
    fetchStore(
      async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('x');
        },
      }),
      'sk',
      'u',
      NOW
    ),
    fetchStore(respond(200, {}), '', 'u', NOW),
  ];
  for (const p of bad)
    await assert.rejects(p, { code: 'SOURCE_UNAVAILABLE', status: 503 });
});
