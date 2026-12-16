import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { refreshStore } from '../src/account.js';
import { subscriptionRowId } from '../src/revenuecat.js';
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

// ---- RP-SUB-02-05 Schritt 2: Abo-Zeile, Halterwechsel, eigener Abschluss ----

const KEY = 'app_store:mealkat_plus_monthly:2026-10-20T10:00:00Z';
const rowOf = async (w, key = KEY) =>
  w.deps.db.get('store_subscriptions', subscriptionRowId(key));

/** K1 schliesst ab, K2 stellt das Abo danach wieder her; RevenueCat meldet es nur noch K2. */
async function takeover(w) {
  w.addUser('k1', { createdAt: '2026-12-01T00:00:00.000Z' });
  w.addUser('k2', { createdAt: '2026-12-13T00:00:00.000Z' }); // Testzeit laeuft
  w.rc.k1 = fx('active');
  await refreshStore(w.deps, 'k1', { force: true });
  w.rc.k2 = fx('active');
  w.rc.k1 = fx('no-entitlement');
  return refreshStore(w.deps, 'k2', { force: true });
}

test('UC-SUB-02 AC-21: Abo wandert zum zuletzt wiederherstellenden Konto', async () => {
  const w = makeWorld();
  const acc = await takeover(w);
  const row = await rowOf(w);
  assert.equal(row.holderId, 'k2');
  assert.equal(row.purchaserId, 'k1');
  assert.deepEqual(acc.previousHolders, ['k1']);
});

test('UC-SUB-02 AC-25: uebernommenes Abo beendet die Testzeit nie, auch bei spaeterem Abgleich', async () => {
  const w = makeWorld();
  const acc = await takeover(w);
  assert.equal(acc.storeFirstSeenAt, null);
  advance(w, 2 * 60 * 60 * 1000);
  const later = await refreshStore(w.deps, 'k2', { force: true });
  assert.equal(later.storeFirstSeenAt, null);
  assert.equal(later.previousHolders.length, 0);
  assert.equal(
    (await w.deps.db.get('entitlements', 'k2')).storeFirstSeenAt,
    null
  );
});

test('UC-SUB-02 AC-5: Testzeit wird nur einmal je Konto beendet', async () => {
  const w = makeWorld();
  w.addUser('u1');
  w.rc.u1 = fx('expired');
  const first = await refreshStore(w.deps, 'u1', { force: true });
  assert.equal(first.storeFirstSeenAt, '2026-12-01T09:00:00.000Z');
  w.rc.u1 = fx('two-subscriptions'); // spaeteres, eigenes zweites Abo
  const later = await refreshStore(w.deps, 'u1', { force: true });
  assert.equal(later.storeFirstSeenAt, '2026-12-01T09:00:00.000Z');
  assert.equal(
    (await w.deps.db.get('entitlements', 'u1')).storeFirstSeenAt,
    '2026-12-01T09:00:00.000Z'
  );
});

test('UC-SUB-02 AC-30: das bisherige Konto ist sofort inaktiv', async () => {
  const w = makeWorld();
  await takeover(w);
  const e1 = await w.deps.db.get('entitlements', 'k1');
  assert.equal(e1.storeActive, false);
  assert.equal(e1.storeCheckedAt, w.deps.now().toISOString());
});

test('409 beim Anlegen der Abo-Zeile: vorhandene Zeile gilt, kein Halterwechsel', async () => {
  const w = makeWorld();
  w.addUser('k1');
  w.addUser('k2');
  w.rc.k2 = fx('active');
  const create = w.deps.db.create;
  w.deps.db.create = async (t, id, data, p) => {
    if (t === 'store_subscriptions') {
      await create(t, id, { purchaserId: 'k1', holderId: 'k1' }); // gleichzeitig angelegt
    }
    return create(t, id, data, p);
  };
  const acc = await refreshStore(w.deps, 'k2', { force: true });
  assert.equal((await rowOf(w)).holderId, 'k2');
  assert.equal((await rowOf(w)).purchaserId, 'k1');
  assert.deepEqual(acc.previousHolders, ['k1']);
});

test('Vorbesitzer-Abruf ist eine Ebene: keine Halterpflege, keine Folgeabrufe', async () => {
  const w = makeWorld();
  w.addUser('k1');
  w.addUser('k2');
  w.rc.k1 = fx('active');
  await refreshStore(w.deps, 'k1', { force: true });
  w.rc.k2 = fx('active');
  w.rc.k1 = fx('active'); // RevenueCat meldet das Abo (noch) beiden
  await refreshStore(w.deps, 'k2', { force: true });
  assert.equal((await rowOf(w)).holderId, 'k2'); // k1 holt es nicht zurueck
  assert.equal(w.rcCalls.length, 3);
});

test('Bestandsabo ohne Zeile gilt als eigener Abschluss', async () => {
  const w = makeWorld();
  w.addUser('u1');
  w.rc.u1 = fx('active');
  const acc = await refreshStore(w.deps, 'u1', { force: true });
  assert.equal(acc.storeFirstSeenAt, '2026-10-20T10:00:00.000Z');
  assert.deepEqual(await rowOf(w), {
    $id: subscriptionRowId(KEY),
    purchaserId: 'u1',
    holderId: 'u1',
  });
});

test('Fehler beim Vorbesitzer-Abruf bricht den Abruf des neuen Halters nicht ab', async () => {
  const w = makeWorld();
  w.addUser('k1');
  w.addUser('k2');
  w.rc.k1 = fx('active');
  await refreshStore(w.deps, 'k1', { force: true });
  w.rc.k2 = fx('active');
  w.rc.k1 = 500;
  const logs = [];
  w.deps.log = (m) => logs.push(m);
  const acc = await refreshStore(w.deps, 'k2', { force: true });
  assert.equal(acc.store.active, true);
  assert.deepEqual(acc.previousHolders, ['k1']);
  assert.ok(logs.some((m) => m.startsWith('TAKEOVER_REFRESH_FAILED')));
});

test('Upsert der entitlements scheitert: Halter bleibt, Wiederholung erkennt den Vorbesitzer', async () => {
  const w = makeWorld();
  w.addUser('k1');
  w.addUser('k2');
  w.rc.k1 = fx('active');
  await refreshStore(w.deps, 'k1', { force: true });
  w.rc.k2 = fx('active');
  w.rc.k1 = fx('no-entitlement');
  const update = w.deps.db.update;
  const create = w.deps.db.create;
  let broken = true;
  const guard = (fn) => async (t, id, data, p) => {
    if (broken && t === 'entitlements' && id === 'k2') {
      throw Object.assign(new Error('down'), { code: 500 });
    }
    return fn(t, id, data, p);
  };
  w.deps.db.update = guard(update);
  w.deps.db.create = guard(create);
  await assert.rejects(refreshStore(w.deps, 'k2', { force: true }));
  assert.equal((await rowOf(w)).holderId, 'k1');
  broken = false;
  const acc = await refreshStore(w.deps, 'k2', { force: true });
  assert.deepEqual(acc.previousHolders, ['k1']);
  assert.equal((await rowOf(w)).holderId, 'k2');
});

test('Vorbesitzer-Abruf scheitert: storeCheckedAt zurueckgesetzt, auch ohne Zuruecksetzen kein Abbruch', async () => {
  const w = makeWorld();
  w.addUser('k1');
  w.addUser('k2');
  w.rc.k1 = fx('active');
  await refreshStore(w.deps, 'k1', { force: true });
  w.rc.k2 = fx('active');
  w.rc.k1 = 500;
  const logs = [];
  w.deps.log = (m) => logs.push(m);
  await refreshStore(w.deps, 'k2', { force: true });
  assert.equal(
    (await w.deps.db.get('entitlements', 'k1')).storeCheckedAt,
    null
  );
  // ohne Drossel: der naechste (nicht erzwungene) Abruf fragt RevenueCat neu
  w.rc.k1 = fx('no-entitlement');
  const before = w.rcCalls.length;
  const acc = await refreshStore(w.deps, 'k1');
  assert.equal(w.rcCalls.length, before + 1);
  assert.equal(acc.store.active, false);

  // Zuruecksetzen scheitert selbst: nur loggen
  const w2 = makeWorld();
  w2.addUser('k1');
  w2.addUser('k2');
  w2.rc.k1 = fx('active');
  await refreshStore(w2.deps, 'k1', { force: true });
  w2.rc.k2 = fx('active');
  w2.rc.k1 = 500;
  const log2 = [];
  w2.deps.log = (m) => log2.push(m);
  const update = w2.deps.db.update;
  w2.deps.db.update = async (t, id, ...r) => {
    if (t === 'entitlements' && id === 'k1') throw new Error('down');
    return update(t, id, ...r);
  };
  const ok = await refreshStore(w2.deps, 'k2', { force: true });
  assert.equal(ok.store.active, true);
  assert.ok(log2.includes('TAKEOVER_RESET_FAILED'));
});
