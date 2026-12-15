import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/main.js';
import { wire } from '../src/wire.js';
import { makeWorld } from './support/fakes.js';

const OLD = '2025-01-01T00:00:00.000Z';
const fire = (w, event) =>
  handle({ trigger: 'event', headers: { 'x-appwrite-event': event } }, w.deps);
const row = (w, id = 'T') => w.deps.db.get('households', id);
const notes = (w) => [...(w.tables.notifications?.values() ?? [])];

function world() {
  const w = makeWorld();
  w.addUser('a', { createdAt: OLD, name: 'Anna' });
  w.addUser('b', { createdAt: OLD });
  w.addTeam('T', [['a', 'owner'], ['b']]);
  wire(w.deps);
  return w;
}

test('Ereignis teams.*.delete ohne Grund -> owner_deleted, keine Nachricht an den Eigentuemer', async () => {
  const w = world();
  await w.deps.db.create('households', 'T', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
  });
  await w.deps.teams.delete('T'); // mealkat-account-delete
  assert.equal((await fire(w, 'teams.T.delete')).status, 200);
  assert.equal(await row(w), null);
  assert.deepEqual(
    notes(w).map((n) => [n.recipientAuthId, JSON.parse(n.payload).reason]),
    [['b', 'owner_deleted']]
  );
});

test('Ereignisfolge aus V-2: Mitgliedschafts-Ereignisse vor teams.*.delete starten keine Frist', async () => {
  const w = world();
  await w.deps.db.create('households', 'T', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
  });
  await w.deps.teams.delete('T');
  await fire(w, 'teams.T.memberships.m_T_a.delete');
  await fire(w, 'teams.T.memberships.m_T_b.delete');
  await fire(w, 'teams.T.delete');
  assert.equal(await row(w), null);
  assert.equal(notes(w).length, 1); // genau eine Nachricht, keine Fristnachricht
});

test('Ereignis Mitgliedschaft: gleicht das Team ab', async () => {
  const w = world();
  await fire(w, 'teams.T.memberships.m_T_b.create');
  const h = await row(w);
  assert.ok(h.graceEndsAt); // zwei Personen, ungedeckt -> Frist
  assert.equal(notes(w).length, 2);
});

test('Ereignis ohne Team-Bezug oder ohne Namen wird ignoriert', async () => {
  const w = world();
  assert.equal((await fire(w, 'users.a.update.name')).status, 200);
  assert.equal((await fire(w, undefined)).status, 200);
  assert.equal(await row(w), null);
});
