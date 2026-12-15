import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { refreshStore } from '../src/account.js';
import { resolveLevel } from '../src/access.js';
import { advance, makeWorld } from './support/fakes.js';

const fx = (n) =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/revenuecat-${n}.json`, import.meta.url))
  );

const snapshotOf = (acc, now) =>
  resolveLevel(
    {
      serverNow: now,
      account: {
        trialEndsAt: acc.trialEndsAt,
        store: acc.store,
        label: acc.label,
        trialImportsUsed: 0,
        lastDissolvedAt: null,
        storeFirstSeenAt: acc.storeFirstSeenAt,
      },
      household: null,
    },
    now
  ).level;

test('UC-SUB-08 AC-5: kein Store-Anspruch nach Ablauf der Testzeit', async () => {
  const w = makeWorld();
  w.addUser('u1', { createdAt: '2026-11-01T00:00:00.000Z' }); // Testzeit seit 2026-11-15 vorbei
  const acc = await refreshStore(w.deps, 'u1');
  assert.equal(acc.store.active, false); // die Function legt nie von sich aus einen Anspruch an
  assert.equal(snapshotOf(acc, w.deps.now().toISOString()), 'recipeBook');
  assert.equal((await w.deps.db.get('entitlements', 'u1')).storeActive, false);
});

test('UC-SUB-08 AC-19: eigene Testtage verfallen mit dem ersten Abo', async () => {
  const w = makeWorld();
  w.addUser('u1', { createdAt: '2026-12-13T00:00:00.000Z' }); // Testzeit läuft noch
  assert.equal(
    snapshotOf(
      await refreshStore(w.deps, 'u1', { force: true }),
      w.deps.now().toISOString()
    ),
    'trial'
  );
  w.rc.u1 = fx('expired'); // erstes eigenes Abo am 2026-12-01, abgelaufen
  const acc = await refreshStore(w.deps, 'u1', { force: true });
  assert.equal(acc.store.active, false);
  assert.equal(snapshotOf(acc, w.deps.now().toISOString()), 'recipeBook');
});

test('UC-SUB-08 AC-21: hadStore bleibt gesetzt', async () => {
  const w = makeWorld();
  w.addUser('u1');
  w.rc.u1 = fx('expired');
  const first = await refreshStore(w.deps, 'u1', { force: true });
  assert.equal(first.storeFirstSeenAt, '2026-12-01T09:00:00.000Z');
  delete w.rc.u1; // RevenueCat kennt den Kunden nicht mehr (404)
  const later = await refreshStore(w.deps, 'u1', { force: true });
  assert.equal(later.storeFirstSeenAt, '2026-12-01T09:00:00.000Z');
});

test('UC-SUB-06 AC-18: Label wird ausgewertet', async () => {
  const w = makeWorld();
  w.addUser('u1', {
    labels: ['mealkatplus'],
    createdAt: '2025-01-01T00:00:00.000Z',
  });
  w.addUser('u2', { labels: ['other'], createdAt: '2025-01-01T00:00:00.000Z' });
  assert.equal((await refreshStore(w.deps, 'u1')).label, true);
  assert.equal((await refreshStore(w.deps, 'u2')).label, false);
});

test('UC-SUB-06 AC-33: Stand je Konto', async () => {
  const w = makeWorld();
  w.addUser('u1');
  w.addUser('u2');
  w.rc.u1 = fx('active');
  const a = await refreshStore(w.deps, 'u1');
  const b = await refreshStore(w.deps, 'u2');
  assert.deepEqual([a.store.active, b.store.active], [true, false]);
  assert.equal(
    (await w.deps.db.get('entitlements', 'u1')).storeUntil,
    '2026-12-20T10:00:00.000Z'
  );
  assert.equal((await w.deps.db.get('entitlements', 'u2')).storeActive, false);
});

test('Zahlungsnachversuch gilt als aktiv', async () => {
  const w = makeWorld();
  w.addUser('u1');
  w.rc.u1 = fx('grace');
  const acc = await refreshStore(w.deps, 'u1');
  assert.equal(acc.store.active, true);
  assert.equal(acc.store.until, '2026-12-18T10:00:00.000Z');
});

test('Drossel: zweiter Aufruf innerhalb 1 h ruft RevenueCat nicht erneut', async () => {
  const w = makeWorld();
  w.addUser('u1');
  w.rc.u1 = fx('active');
  await refreshStore(w.deps, 'u1');
  await refreshStore(w.deps, 'u1');
  assert.equal(w.rcCalls.length, 1);
  await refreshStore(w.deps, 'u1', { force: true }); // sync fragt immer
  assert.equal(w.rcCalls.length, 2);
  advance(w, 61 * 60 * 1000);
  await refreshStore(w.deps, 'u1');
  assert.equal(w.rcCalls.length, 3);
});

test('RevenueCat oder Konto nicht lesbar -> SOURCE_UNAVAILABLE, Zeile bleibt unveraendert', async () => {
  const w = makeWorld();
  w.addUser('u1');
  w.rc.u1 = 500;
  await assert.rejects(refreshStore(w.deps, 'u1'), {
    code: 'SOURCE_UNAVAILABLE',
  });
  assert.equal(await w.deps.db.get('entitlements', 'u1'), null);
  await assert.rejects(refreshStore(w.deps, 'ghost'), {
    code: 'SOURCE_UNAVAILABLE',
  });
});

test('lastDissolvedAt wird beim Neuschreiben des Anspruchs nicht ueberschrieben', async () => {
  const w = makeWorld();
  w.addUser('u1');
  await w.deps.db.create('entitlements', 'u1', {
    lastDissolvedAt: '2026-12-10T08:00:00.000Z',
  });
  const acc = await refreshStore(w.deps, 'u1');
  assert.equal(acc.lastDissolvedAt, '2026-12-10T08:00:00.000Z');
  assert.equal(
    (await w.deps.db.get('entitlements', 'u1')).lastDissolvedAt,
    '2026-12-10T08:00:00.000Z'
  );
});
