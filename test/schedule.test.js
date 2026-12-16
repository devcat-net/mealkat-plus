import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/main.js';
import { runSchedule } from '../src/schedule.js';
import { wire } from '../src/wire.js';
import { advance, makeWorld, subscriber } from './support/fakes.js';

const OLD = '2025-01-01T00:00:00.000Z';
const H = 60 * 60 * 1000;
const at = (min) => `2026-12-15T12:${min}:00.000Z`;
const tick = (w) => handle({ trigger: 'schedule', headers: {} }, w.deps);

/** Wie `world`, aber mit der echten Verdrahtung (Aufloesen, Nachricht, Zeitplan). */
function world(now = at('20')) {
  const w = makeWorld({ now });
  w.addUser('a', { createdAt: OLD, name: 'Anna' });
  w.addUser('b', { createdAt: OLD });
  w.addTeam('T', [['a', 'owner'], ['b']]);
  wire(w.deps);
  return w;
}
const row = (w, t, id) => w.deps.db.get(t, id);
const notes = (w) => [...(w.tables.notifications?.values() ?? [])];

test('UC-SUB-06 AC-36: Zeitplan loest abgelaufene Frist auf', async () => {
  const w = world();
  await w.deps.db.create('households', 'T', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
    graceEndsAt: new Date(w.clock.getTime() - H).toISOString(),
  });
  assert.equal((await tick(w)).status, 200);
  assert.equal(await w.deps.teams.get('T'), null);
  assert.equal(await row(w, 'households', 'T'), null);
  assert.deepEqual(
    notes(w)
      .map((n) => n.recipientAuthId)
      .sort(),
    ['a', 'b']
  );
});

test('UC-TEAM-12 AC-29: Aufloesung ohne App-Oeffnung', async () => {
  const w = world();
  await w.deps.db.create('households', 'T', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
    graceEndsAt: new Date(w.clock.getTime() + 2 * H).toISOString(),
  });
  await runSchedule(w.deps);
  assert.ok(await w.deps.teams.get('T')); // Frist laeuft noch
  advance(w, 3 * H);
  await runSchedule(w.deps);
  assert.equal(await w.deps.teams.get('T'), null);
});

test('UC-TEAM-12 AC-32: Wiederholung im naechsten Lauf', async () => {
  const w = world();
  await w.deps.db.create('households', 'T', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
    graceEndsAt: new Date(w.clock.getTime() - H).toISOString(),
  });
  let fail = true;
  const del = w.deps.teams.delete;
  w.deps.teams.delete = async (id) => {
    if (fail) throw new Error('teams down');
    return del(id);
  };
  assert.equal((await tick(w)).status, 200); // Fehler einer Einheit stoppt den Lauf nicht
  assert.ok(await w.deps.teams.get('T'));
  fail = false;
  advance(w, 16 * 60 * 1000); // Wiederholungsfenster von 15 min (UC-SUB-06 FF-3)
  await tick(w);
  assert.equal(await w.deps.teams.get('T'), null);
  assert.equal(await row(w, 'households', 'T'), null);
});

test('Nachzug scheitert nach teams.delete: der naechste Lauf stellt fertig, ohne zweite Nachricht', async () => {
  const w = world();
  await w.deps.db.create('households', 'T', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
    graceEndsAt: new Date(w.clock.getTime() - H).toISOString(),
  });
  let fail = true;
  const remove = w.deps.db.remove;
  w.deps.db.remove = async (t, id) => {
    if (t === 'households' && fail) throw new Error('boom');
    return remove(t, id);
  };
  await tick(w);
  assert.ok(await row(w, 'households', 'T')); // Team weg, Zeile steht
  fail = false;
  advance(w, 16 * 60 * 1000); // naechster Lauf nach dem Wiederholungsfenster
  await tick(w);
  assert.equal(await row(w, 'households', 'T'), null);
  assert.equal(notes(w).length, 2);
});

test('Zahler: Grenze 50 je Lauf, Rest im naechsten Lauf', async () => {
  const w = makeWorld({ now: at('20') });
  wire(w.deps);
  const stale = new Date(w.clock.getTime() - 2 * H).toISOString();
  for (let i = 0; i < 51; i++) {
    const id = `p${String(i).padStart(2, '0')}`;
    w.addUser(id, { createdAt: OLD });
    // je Konto ein eigenes Abo, sonst wandert eines zwischen den Konten (Halterwechsel)
    w.rc[id] = subscriber({
      expires: '2027-12-15T10:00:00Z',
      original: `2026-10-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z`,
      product: `plus_${id}`,
    });
    await w.deps.db.create('entitlements', id, {
      storeActive: true,
      storeUntil: '2026-12-20T00:00:00.000Z',
      storeCheckedAt: stale,
    });
  }
  await runSchedule(w.deps);
  assert.equal(w.rcCalls.length, 50);
  await runSchedule(w.deps);
  assert.equal(w.rcCalls.length, 51);
});

test('Zahler: geaenderter Anspruch gleicht das Team ab (Zahler faellt weg -> Frist)', async () => {
  const w = world();
  const stale = new Date(w.clock.getTime() - 2 * H).toISOString();
  await w.deps.db.create('entitlements', 'a', {
    storeActive: true,
    storeUntil: '2026-12-20T00:00:00.000Z',
    storeCheckedAt: stale,
  });
  await w.deps.db.create('households', 'T', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
    coveredBy: 'a',
    coverSource: 'store',
  });
  w.rc.a = subscriber({ expires: '2026-12-01T00:00:00Z' }); // abgelaufen
  const out = await runSchedule(w.deps);
  assert.equal(out.payers, 1);
  const h = await row(w, 'households', 'T');
  assert.equal(h.coveredBy, null);
  assert.ok(h.graceEndsAt);
  assert.equal(notes(w).length, 2);
});

test('Zahler: unveraenderter Anspruch gleicht kein Team ab', async () => {
  const w = world();
  const stale = new Date(w.clock.getTime() - 2 * H).toISOString();
  await w.deps.db.create('entitlements', 'a', {
    storeActive: true,
    storeUntil: '2027-12-15T10:00:00.000Z',
    storeWillRenew: true,
    storeCheckedAt: stale,
  });
  w.rc.a = subscriber({ expires: '2027-12-15T10:00:00Z' });
  const out = await runSchedule(w.deps);
  assert.equal(out.payers, 0);
  assert.equal(await row(w, 'households', 'T'), null);
});

test('Rollout: Bestandsteam ohne Zeile, ungedeckt, mehrere Personen -> Frist (erster Lauf der Stunde)', async () => {
  const w = world(at('05'));
  await runSchedule(w.deps);
  const h = await row(w, 'households', 'T');
  assert.equal(
    h.graceEndsAt,
    new Date(w.clock.getTime() + 72 * H).toISOString()
  );
  assert.equal(notes(w).length, 2);
});

test('Rueckfall-Durchlauf nur im ersten Lauf der Stunde', async () => {
  const w = world(at('20'));
  await runSchedule(w.deps);
  assert.equal(await row(w, 'households', 'T'), null);
});

test('Rueckfall-Durchlauf: Zeile mit fehlendem Team -> Nachzug (verpasstes teams.*.delete)', async () => {
  const w = world(at('05'));
  await w.deps.db.create('households', 'G', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
  });
  await runSchedule(w.deps);
  assert.equal(await row(w, 'households', 'G'), null);
  assert.deepEqual(
    notes(w)
      .filter((n) => n.teamId === 'G')
      .map((n) => [n.teamId, n.recipientAuthId, JSON.parse(n.payload).reason]),
    [['G', 'b', 'owner_deleted']]
  );
});

test('Rueckfall-Durchlauf: Team mit einer Person ohne Zeile bleibt unberuehrt', async () => {
  const w = makeWorld({ now: at('05') });
  w.addUser('a', { createdAt: OLD });
  w.addTeam('S', [['a', 'owner']]);
  wire(w.deps);
  const out = await runSchedule(w.deps);
  assert.equal(out.sweep, 0);
  assert.equal(await row(w, 'households', 'S'), null);
});
