import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/main.js';
import { dissolveHousehold, finishDissolution } from '../src/dissolve.js';
import { reconcile } from '../src/reconcile.js';
import { advance, makeWorld, subscriber } from './support/fakes.js';

const OLD = '2025-01-01T00:00:00.000Z';
const H = 60 * 60 * 1000;
const call = (w, userId, body) =>
  handle(
    {
      trigger: 'http',
      headers: userId ? { 'x-appwrite-user-id': userId } : {},
      body,
    },
    w.deps
  );
const dissolve = (w, userId = 'a') =>
  call(w, userId, { action: 'dissolve', teamId: 'T' });

/** Haushalt T: Eigentuemer a (Anna), Mitglieder b, c; eine offene Einladung d. */
function household() {
  const w = makeWorld();
  for (const id of ['a', 'b', 'c']) {
    w.addUser(id, { createdAt: OLD, name: id === 'a' ? 'Anna' : id });
  }
  w.addTeam('T', [['a', 'owner'], ['b'], ['c']], { pending: ['d'] });
  w.memberships.T[0].userName = 'Anna';
  // Inhalte der Mitglieder, die nie angefasst werden duerfen.
  w.tables.recipes = new Map([
    ['r1', { $id: 'r1', owner: 'b' }],
    ['r2', { $id: 'r2', owner: 'a' }],
  ]);
  return w;
}
const rowOf = (w, t, id) => w.deps.db.get(t, id);
const dissolved = (w) =>
  w.notified.filter((n) => n.type === 'household_dissolved');

test('UC-TEAM-12 AC-3: Aufloesen entfernt alle Mitgliedschaften', async () => {
  const w = household();
  const out = await dissolve(w);
  assert.deepEqual(out, {
    status: 200,
    body: { ok: true, alreadyDissolved: false },
  });
  assert.equal(await w.deps.teams.get('T'), null);
  assert.deepEqual(await w.deps.teams.memberships('T'), []);
  assert.equal(await rowOf(w, 'households', 'T'), null);
});

test('UC-TEAM-12 AC-4: keine Inhalte der Mitglieder werden beruehrt', async () => {
  const w = household();
  await dissolve(w);
  assert.deepEqual([...w.tables.recipes.keys()], ['r1', 'r2']);
  assert.equal(w.tables.recipes.get('r1').owner, 'b');
});

test('UC-TEAM-12 AC-31: Besitz je Rezept bleibt', async () => {
  const w = household();
  await dissolve(w);
  assert.deepEqual(
    [...w.tables.recipes.values()].map((r) => [r.$id, r.owner]),
    [
      ['r1', 'b'],
      ['r2', 'a'],
    ]
  );
});

test('UC-TEAM-12 AC-9: nur der Eigentuemer loest auf', async () => {
  const w = household();
  const out = await dissolve(w, 'b');
  assert.deepEqual(out, {
    status: 403,
    body: { ok: false, code: 'NOT_OWNER' },
  });
  assert.ok(await w.deps.teams.get('T'));
  assert.equal(
    (await call(w, undefined, { action: 'dissolve', teamId: 'T' })).status,
    401
  );
});

test('UC-TEAM-12 AC-6: Nachricht an alle ausser dem Eigentuemer, Name im Eintrag', async () => {
  const w = household();
  await dissolve(w);
  assert.deepEqual(dissolved(w), [
    {
      type: 'household_dissolved',
      teamId: 'T',
      recipients: ['b', 'c'],
      reason: 'owner_left',
      actorName: 'Anna',
    },
  ]);
  // Einladungen und lastDissolvedAt je Mitglied
  const stamp = w.clock.toISOString();
  for (const id of ['a', 'b', 'c']) {
    assert.equal((await rowOf(w, 'entitlements', id)).lastDissolvedAt, stamp);
  }
});

test('UC-TEAM-12 AC-24: Abbruch vor teams.delete aendert nichts', async () => {
  const w = household();
  w.deps.db.create = async () => {
    throw new Error('db down');
  };
  const out = await dissolve(w);
  assert.deepEqual(out, {
    status: 500,
    body: { ok: false, code: 'SERVER_ERROR' },
  });
  assert.ok(await w.deps.teams.get('T'));
  assert.equal(await rowOf(w, 'households', 'T'), null);
  assert.deepEqual(w.notified, []);
});

test('UC-TEAM-12 AC-24: scheitert teams.delete, bleibt der Haushalt und der Grund wird zurueckgenommen', async () => {
  const w = household();
  w.deps.teams.delete = async () => {
    throw new Error('teams down');
  };
  assert.equal((await dissolve(w)).status, 500);
  assert.ok(await w.deps.teams.get('T'));
  const row = await rowOf(w, 'households', 'T');
  assert.equal(row.dissolveReason, null);
  assert.deepEqual(w.notified, []);
});

test('UC-TEAM-12 AC-25: Wiederaufsetzen nach Abbruch im Nachzug', async () => {
  const w = household();
  let fail = true;
  const notify = w.deps.notify;
  w.deps.notify = async (n) => {
    if (fail) throw new Error('messaging down');
    return notify(n);
  };
  assert.equal((await dissolve(w)).status, 500);
  // Team ist weg, die Zeile steht noch mit Grund und Mitgliedern.
  assert.equal(await w.deps.teams.get('T'), null);
  const row = await rowOf(w, 'households', 'T');
  assert.equal(row.dissolveReason, 'owner_left');
  assert.deepEqual(row.memberIds, ['a', 'b', 'c']);
  fail = false;
  await finishDissolution(w.deps, 'T');
  assert.equal(dissolved(w).length, 1);
  assert.equal(await rowOf(w, 'households', 'T'), null);
});

test('UC-TEAM-12 AC-26: zweiter Aufruf meldet Erfolg (alreadyDissolved)', async () => {
  const w = household();
  await dissolve(w);
  const again = await dissolve(w);
  assert.deepEqual(again, {
    status: 200,
    body: { ok: true, alreadyDissolved: true },
  });
  assert.equal(dissolved(w).length, 1);
});

test('UC-SUB-06 AC-40: Teilfehler im Nachzug laesst die Zeile stehen, Wiederholung heilt', async () => {
  const w = household();
  await w.deps.db.create('invitations', 'i1', {
    senderTeamId: 'T',
    recipientAuthId: 'd',
    status: 'pending',
  });
  let failOnce = true;
  const remove = w.deps.db.remove;
  w.deps.db.remove = async (t, id) => {
    if (t === 'households' && failOnce) {
      failOnce = false;
      throw new Error('boom');
    }
    return remove(t, id);
  };
  assert.equal((await dissolve(w)).status, 500);
  assert.ok(await rowOf(w, 'households', 'T'));
  assert.equal(await rowOf(w, 'invitations', 'i1'), null);
  await finishDissolution(w.deps, 'T');
  assert.equal(await rowOf(w, 'households', 'T'), null);
});

test('UC-TEAM-12 AC-18: Kontoloeschung (owner_deleted), keine Nachricht an den Eigentuemer', async () => {
  const w = household();
  await reconcile(w.deps, 'T'); // legt die Zeile an (Haushalt mit mehreren Personen)
  await w.deps.teams.delete('T'); // wie mealkat-account-delete
  assert.deepEqual(await reconcile(w.deps, 'T'), { gone: true });
  assert.deepEqual(w.finished, ['T']); // Doppelgaenger-Aufruf aus reconcile
  await finishDissolution(w.deps, 'T');
  assert.deepEqual(dissolved(w), [
    {
      type: 'household_dissolved',
      teamId: 'T',
      recipients: ['b', 'c'],
      reason: 'owner_deleted',
    },
  ]);
  assert.equal(
    (await rowOf(w, 'entitlements', 'a')).lastDissolvedAt,
    undefined
  );
  assert.ok((await rowOf(w, 'entitlements', 'b')).lastDissolvedAt);
});

/** reconcile ruft `deps.dissolve`; hier gegen die echte Aufloesung gebunden (Nachricht bleibt der Doppelgaenger). */
const bind = (w) => {
  w.deps.dissolve = (id, reason, actor) =>
    dissolveHousehold(w.deps, id, reason, actor);
  w.deps.finishDissolution = (id) => finishDissolution(w.deps, id);
};

test('UC-TEAM-12 AC-27: Aufloesungslauf nach Frist ohne Bestaetigung (alle inkl. Eigentuemer)', async () => {
  const w = household();
  bind(w);
  await reconcile(w.deps, 'T'); // ungedeckt, drei Mitglieder -> Frist
  assert.ok((await rowOf(w, 'households', 'T')).graceEndsAt);
  advance(w, 73 * H);
  assert.deepEqual(await reconcile(w.deps, 'T'), { dissolved: true });
  assert.equal(await w.deps.teams.get('T'), null);
  assert.deepEqual(dissolved(w), [
    {
      type: 'household_dissolved',
      teamId: 'T',
      recipients: ['a', 'b', 'c'],
      reason: 'grace_expired',
    },
  ]);
  assert.equal(await rowOf(w, 'households', 'T'), null);
});

test('UC-TEAM-12 AC-34: Deckung wird vor dem Wiederholungslauf geprueft', async () => {
  const w = household();
  bind(w);
  await reconcile(w.deps, 'T'); // Frist
  advance(w, 73 * H);
  w.rc.b = subscriber({ expires: '2027-12-15T10:00:00Z' }); // b zahlt vor dem Wiederholungslauf
  await reconcile(w.deps, 'T');
  assert.ok(await w.deps.teams.get('T'));
  const row = await rowOf(w, 'households', 'T');
  assert.equal(row.coveredBy, 'b');
  assert.equal(row.graceEndsAt, null);
  assert.equal(dissolved(w).length, 0);
});
