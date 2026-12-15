import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dissolveHousehold, finishDissolution } from '../src/dissolve.js';
import { notificationId, notify } from '../src/notify.js';
import { reconcile } from '../src/reconcile.js';
import { advance, makeWorld } from './support/fakes.js';

const OLD = '2025-01-01T00:00:00.000Z';
const H = 60 * 60 * 1000;
const rows = (w) => [...(w.tables.notifications?.values() ?? [])];

/** Haushalt T: Eigentuemer a (Anna), b, c; b hat Push (Opt-in und Ziel), c nur Opt-in ohne Ziel. */
function world() {
  const w = makeWorld();
  for (const id of ['a', 'b', 'c']) w.addUser(id, { createdAt: OLD, name: id });
  w.users.b.prefs = { pushEnabled: true };
  w.users.b.targets = [{ providerType: 'push', expired: false }];
  w.users.c.prefs = { pushEnabled: true };
  w.addTeam('T', [['a', 'owner'], ['b'], ['c']]);
  return w;
}
const grace = (w) => ({
  type: 'household_grace',
  teamId: 'T',
  recipients: ['a', 'b', 'c'],
  graceEndsAt: '2026-12-18T12:00:00.000Z',
});
const bound = (w) => {
  w.deps.dissolve = (id, r, actor) => dissolveHousehold(w.deps, id, r, actor);
};

test('UC-TEAM-12 AC-6: Eintrag je Mitglied', async () => {
  const w = world();
  await notify(w.deps, {
    type: 'household_dissolved',
    teamId: 'T',
    recipients: ['b', 'c'],
    reason: 'owner_left',
    actorName: 'Anna',
  });
  const out = rows(w);
  assert.deepEqual(out.map((r) => r.recipientAuthId).sort(), ['b', 'c']);
  const r = out[0];
  assert.equal(r.type, 'household_dissolved');
  assert.equal(r.targetType, 'household');
  assert.equal(r.targetId, 'T');
  assert.equal(r.actorName, 'Anna');
  assert.deepEqual(JSON.parse(r.payload), { reason: 'owner_left' });
  assert.equal(r.read, false);
  assert.equal(
    r.$id,
    notificationId('household_dissolved', 'T', r.recipientAuthId)
  );
  assert.equal(r.$id.length, 36);
  assert.deepEqual(w.permissions[`notifications/${r.$id}`], [
    `read("user:${r.recipientAuthId}")`,
    `update("user:${r.recipientAuthId}")`,
    `delete("user:${r.recipientAuthId}")`,
  ]);
});

test('UC-TEAM-12 AC-18: Kontoloeschung, Eintrag ohne den Eigentuemer', async () => {
  const w = world();
  await reconcile(w.deps, 'T'); // Zeile anlegen
  await w.deps.teams.delete('T');
  w.deps.notify = (n) => notify(w.deps, n);
  await finishDissolution(w.deps, 'T');
  assert.deepEqual(
    rows(w)
      .map((r) => r.recipientAuthId)
      .sort(),
    ['b', 'c']
  );
  assert.deepEqual(JSON.parse(rows(w)[0].payload), { reason: 'owner_deleted' });
});

test('UC-TEAM-12 AC-19: Versand nur mit Opt-in und Push-Ziel, Daten tragen die Zeilen-ID', async () => {
  const w = world();
  await notify(w.deps, grace(w));
  assert.equal(rows(w).length, 3); // Eintrag fuer alle, auch ohne Push
  assert.equal(w.pushed.length, 1); // nur b: Opt-in und Ziel
  const [m] = w.pushed;
  assert.deepEqual(m.users, ['b']);
  assert.deepEqual(m.data, {
    type: 'household_grace',
    targetType: 'household',
    targetId: 'T',
    notificationId: notificationId('household_grace', 'T', 'b'),
  });
});

test('UC-TEAM-12 AC-19: Push-Fehler wirft nicht, der Eintrag besteht', async () => {
  const w = world();
  w.deps.push.send = async () => {
    throw new Error('fcm down');
  };
  await notify(w.deps, grace(w));
  assert.equal(rows(w).length, 3);
});

test('UC-TEAM-12 AC-21: Empfaengerkreis je Grund', async () => {
  const cases = [
    ['owner_left', ['b', 'c']],
    ['owner_deleted', ['b', 'c']],
    ['grace_expired', ['a', 'b', 'c']],
  ];
  for (const [reason, expected] of cases) {
    const w = world();
    await reconcile(w.deps, 'T'); // Zeile mit Mitgliedern
    if (reason === 'owner_deleted') {
      await w.deps.teams.delete('T');
    } else {
      bound(w);
      await dissolveHousehold(w.deps, 'T', reason, 'Anna');
    }
    if (reason === 'owner_deleted') await finishDissolution(w.deps, 'T');
    assert.deepEqual(
      w.notified.filter((n) => n.type === 'household_dissolved')[0].recipients,
      expected,
      reason
    );
  }
});

test('UC-TEAM-12 AC-28: Eintrag und Mitteilung (Fristende im Text der Zeile)', async () => {
  const w = world();
  await notify(w.deps, grace(w));
  const r = rows(w).find((x) => x.recipientAuthId === 'b');
  assert.deepEqual(JSON.parse(r.payload), {
    graceEndsAt: '2026-12-18T12:00:00.000Z',
  });
  assert.equal(w.pushed[0].title, 'Household');
});

test('UC-TEAM-12 AC-33: genau eine Zeile und ein Push nach dem Wiederholungslauf', async () => {
  const w = world();
  const n = {
    type: 'household_dissolved',
    teamId: 'T',
    recipients: ['b', 'c'],
    reason: 'grace_expired',
  };
  await notify(w.deps, n);
  await notify(w.deps, n);
  assert.equal(rows(w).length, 2);
  assert.equal(w.pushed.length, 1);
});

test('UC-SUB-06 AC-8: Versand der Fristnachricht beim Fristbeginn', async () => {
  const w = world();
  w.rc.a = { subscriber: { entitlements: {}, subscriptions: {} } };
  w.deps.notify = (n) => notify(w.deps, n);
  await reconcile(w.deps, 'T'); // ungedeckt, drei Mitglieder -> Frist + Nachricht
  assert.equal(rows(w).length, 3);
  assert.equal(w.pushed.length, 1);
  assert.equal(
    JSON.parse(rows(w)[0].payload).graceEndsAt,
    new Date(w.clock.getTime() + 72 * H).toISOString()
  );
});

test('UC-SUB-06 AC-35: Eintrag erzeugen; eine zweite Frist frischt den Eintrag auf, ohne Push', async () => {
  const w = world();
  await notify(w.deps, grace(w));
  const first = rows(w).find((x) => x.recipientAuthId === 'b');
  await w.deps.db.update('notifications', first.$id, { read: true });
  await notify(w.deps, {
    ...grace(w),
    graceEndsAt: '2026-12-25T12:00:00.000Z',
  });
  const second = rows(w).find((x) => x.recipientAuthId === 'b');
  assert.equal(rows(w).length, 3);
  assert.equal(second.read, false);
  assert.equal(
    JSON.parse(second.payload).graceEndsAt,
    '2026-12-25T12:00:00.000Z'
  );
  assert.equal(w.pushed.length, 1);
});

test('UC-SUB-08 AC-11: kein Versand zum Ende der Testzeit', async () => {
  const w = makeWorld();
  w.addUser('a', { createdAt: '2026-12-01T00:00:00.000Z' }); // Testzeit endet 2026-12-15
  w.addTeam('S', [['a', 'owner']]);
  w.deps.notify = (n) => notify(w.deps, n);
  advance(w, 24 * H);
  await reconcile(w.deps, 'S');
  assert.deepEqual(rows(w), []);
  assert.deepEqual(w.pushed, []);
});
