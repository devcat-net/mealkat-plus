import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reconcile } from '../src/reconcile.js';
import { advance, makeWorld } from './support/fakes.js';

const fx = (n) =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/revenuecat-${n}.json`, import.meta.url))
  );
const H = 60 * 60 * 1000;
const OLD = '2025-01-01T00:00:00.000Z'; // Testzeit lange vorbei

/** Team T mit Eigentuemer a und Mitglied b; a zahlt (Store aktiv). */
function household(opts = {}) {
  const w = makeWorld();
  w.addUser('a', { createdAt: OLD, name: 'Anna' });
  w.addUser('b', { createdAt: OLD, ...opts.b });
  w.addTeam('T', [['a', 'owner'], ['b']], opts.team);
  w.rc.a = fx('active');
  return w;
}
const row = (w, t = 'households', id = 'T') => w.deps.db.get(t, id);
const pastRenewal = (w) => advance(w, 61 * 60 * 1000); // Drossel faellt weg

test('UC-SUB-06 AC-17: Fristbeginn', async () => {
  const w = household();
  await reconcile(w.deps, 'T');
  assert.equal((await row(w)).coveredBy, 'a');
  assert.equal((await row(w)).graceEndsAt, null);
  w.rc.a = fx('expired'); // Zahler faellt weg
  pastRenewal(w);
  const view = await reconcile(w.deps, 'T');
  const expected = new Date(w.clock.getTime() + 72 * H).toISOString();
  assert.equal(view.graceEndsAt, expected);
  assert.equal((await row(w)).graceEndsAt, expected);
  assert.equal((await row(w)).coveredBy, null);
  assert.deepEqual(w.notified, [
    {
      type: 'household_grace',
      teamId: 'T',
      recipients: ['a', 'b'],
      graceEndsAt: expected,
    },
  ]);
  assert.deepEqual(
    await row(w, 'ai_usage', 'pot_T').then((r) => [r.month, r.used]),
    ['202612', 0]
  );
});

test('UC-SUB-06 AC-7: Fristbeginn je Ereignis', async () => {
  const losses = {
    'Zahler kuendigt': (w) => (w.rc.a = fx('expired')),
    'Label entfernt': (w) => {
      w.rc.a = fx('expired');
      w.users.a.labels = [];
    },
    'Zahler verlaesst den Haushalt': (w) => {
      w.memberships.T = w.memberships.T.filter((m) => m.userId !== 'a');
      w.addTeam('T', [['b', 'owner']]);
      w.addUser('c', { createdAt: OLD });
      w.memberships.T.push({
        $id: 'm_c',
        userId: 'c',
        roles: ['member'],
        confirm: true,
      });
    },
  };
  for (const [name, lose] of Object.entries(losses)) {
    const w = household();
    if (name === 'Label entfernt') w.users.a.labels = ['mealkatplus'];
    await reconcile(w.deps, 'T');
    lose(w);
    pastRenewal(w);
    await reconcile(w.deps, 'T');
    assert.ok((await row(w)).graceEndsAt, name);
    assert.equal(w.notified.length, 1, name);
  }
});

test('UC-SUB-08 AC-22: Fristbeginn bei Wegfall des Zahlers (Rest in Testzeit)', async () => {
  const w = household({ b: { createdAt: '2026-12-14T00:00:00.000Z' } }); // b in Testzeit
  await reconcile(w.deps, 'T');
  w.rc.a = fx('expired');
  pastRenewal(w);
  await reconcile(w.deps, 'T');
  assert.equal((await row(w)).coveredBy, null); // Testzeit deckt nie
  assert.ok((await row(w)).graceEndsAt);
});

test('UC-SUB-06 AC-11: Topf wird beim Kauf voll', async () => {
  const w = household();
  w.rc.a = undefined;
  delete w.rc.a;
  await reconcile(w.deps, 'T'); // Frist beginnt (a hat nichts)
  await w.deps.db.update('ai_usage', 'pot_T', { used: 150 });
  w.rc.a = fx('active'); // Kauf
  pastRenewal(w);
  const view = await reconcile(w.deps, 'T');
  assert.equal(view.graceEndsAt, null);
  assert.equal((await row(w, 'ai_usage', 'pot_T')).used, 0);
  assert.equal((await row(w)).coveredBy, 'a');
});

test('Gedeckt bleibt gedeckt: laufende Zaehlung wird nicht zurueckgesetzt', async () => {
  const w = household();
  await reconcile(w.deps, 'T');
  await w.deps.db.update('ai_usage', 'pot_T', { used: 33 });
  pastRenewal(w);
  await reconcile(w.deps, 'T');
  assert.equal((await row(w, 'ai_usage', 'pot_T')).used, 33);
});

test('UC-SUB-06 AC-14: Aufloesungslauf findet H1 gedeckt, loest nicht auf', async () => {
  const w = household();
  await w.deps.db.create('households', 'T', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
    coveredBy: null,
    graceEndsAt: new Date(w.clock.getTime() - H).toISOString(), // Frist abgelaufen
  });
  const view = await reconcile(w.deps, 'T'); // a zahlt wieder
  assert.deepEqual(w.dissolved, []);
  assert.equal(view.graceEndsAt, null);
  assert.equal((await row(w)).coveredBy, 'a');
});

test('Frist abgelaufen und weiter ungedeckt: Aufloesen mit grace_expired', async () => {
  const w = household();
  delete w.rc.a;
  await w.deps.db.create('households', 'T', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
    coveredBy: null,
    graceEndsAt: new Date(w.clock.getTime() - H).toISOString(),
  });
  assert.deepEqual(await reconcile(w.deps, 'T'), { dissolved: true });
  assert.deepEqual(w.dissolved, [['T', 'grace_expired']]);
});

test('Laufende Frist bleibt unveraendert und benachrichtigt nicht erneut', async () => {
  const w = household();
  delete w.rc.a;
  await reconcile(w.deps, 'T');
  const first = (await row(w)).graceEndsAt;
  advance(w, 5 * H);
  await reconcile(w.deps, 'T');
  assert.equal((await row(w)).graceEndsAt, first);
  assert.equal(w.notified.length, 1);
});

test('UC-SUB-06 AC-23: Zahler zieht um, voller Topf', async () => {
  const w = makeWorld();
  for (const u of ['b', 'c']) w.addUser(u, { createdAt: OLD });
  w.addUser('a', { createdAt: OLD });
  w.addTeam('T2', [['b', 'owner'], ['c']]);
  await reconcile(w.deps, 'T2'); // niemand zahlt: Frist, Topf gesichert
  await w.deps.db.update('ai_usage', 'pot_T2', { used: 120 });
  w.memberships.T2.push({
    $id: 'm_a',
    userId: 'a',
    roles: ['member'],
    confirm: true,
  });
  w.rc.a = fx('active'); // der Zahler tritt bei
  await reconcile(w.deps, 'T2');
  assert.equal((await row(w, 'ai_usage', 'pot_T2')).used, 0);
  assert.equal((await row(w, 'households', 'T2')).graceEndsAt, null);
});

test('UC-SUB-06 AC-37: Frist nur mit Mitgliedern (allein: keine Frist, Einladungen weg)', async () => {
  const w = makeWorld();
  w.addUser('b', { createdAt: OLD });
  w.addTeam('T', [['b', 'owner']], { pending: ['x'] });
  await w.deps.db.create('invitations', 'i1', {
    senderTeamId: 'T',
    status: 'pending',
  });
  await w.deps.db.create('invitations', 'i2', {
    senderTeamId: 'OTHER',
    status: 'pending',
  });
  const view = await reconcile(w.deps, 'T');
  assert.equal(view.graceEndsAt, null);
  assert.equal(await row(w), null); // keine Zeile fuer einen allein stehenden, ungedeckten Haushalt
  assert.deepEqual(w.removedMemberships, [['T', 'm_T_x']]);
  assert.equal(await row(w, 'invitations', 'i1'), null);
  assert.ok(await row(w, 'invitations', 'i2')); // fremde Einladung bleibt
  assert.deepEqual(w.notified, []);
});

test('Teamwechsel: der Zahler geht, der alte Haushalt bleibt allein ohne Frist, der neue ist gedeckt', async () => {
  const w = household();
  await reconcile(w.deps, 'T');
  // a (Zahler) wechselt in Team T2 zu c
  w.memberships.T = w.memberships.T.filter((m) => m.userId !== 'a');
  w.addUser('c', { createdAt: OLD });
  w.addTeam('T2', [['c', 'owner'], ['a']]);
  pastRenewal(w);
  await reconcile(w.deps, 'T'); // nur b ist uebrig
  await reconcile(w.deps, 'T2');
  assert.equal(await row(w), null);
  assert.equal((await row(w, 'households', 'T2')).coveredBy, 'a');
  assert.deepEqual(w.notified, []);
});

test('V-2: Team fehlt (404) -> Nachzug ueber finishDissolution, kein Fristbeginn, nichts geschrieben', async () => {
  const w = makeWorld();
  assert.deepEqual(await reconcile(w.deps, 'GONE'), { gone: true });
  assert.deepEqual(w.finished, ['GONE']);
  assert.equal(w.tables.households?.size ?? 0, 0);
  assert.deepEqual(w.notified, []);
});

test('Deckung: Store-Zahler hat Vorrang vor Label, Name fuer "bezahlt von"', async () => {
  const w = household();
  w.users.b.labels = ['mealkatplus'];
  const view = await reconcile(w.deps, 'T');
  assert.deepEqual(
    [view.coveredBy, view.coverSource, view.coveredByName],
    ['a', 'store', 'Anna']
  );
});

test('Label deckt ohne Abo (coverSource label, kein coverEndsAt)', async () => {
  const w = household();
  delete w.rc.a;
  w.users.b.labels = ['mealkatplus'];
  const view = await reconcile(w.deps, 'T');
  assert.deepEqual(
    [view.coveredBy, view.coverSource, view.coveredByName, view.coverEndsAt],
    ['b', 'label', null, null]
  );
});

test('UC-SUB-05 AC-9: Stand des Haushalts nach der Kuendigung des Zahlers (coverEndsAt nur ohne Label und ohne Verlaengerung)', async () => {
  const w = household();
  w.rc.a = fx('unsubscribed'); // laeuft 2026-12-20 aus, verlaengert nicht
  const view = await reconcile(w.deps, 'T');
  assert.equal(view.coverEndsAt, '2026-12-20T10:00:00.000Z');
});

test('Gesamtzahl Uebergangstabelle: vier Uebergaenge x gedeckt/ungedeckt', async () => {
  // ungedeckt->gedeckt, gedeckt->ungedeckt(>1), ungedeckt allein, Frist abgelaufen
  // sind oben einzeln belegt; hier die Rest-Kombination gedeckt+allein+Einladung:
  const w = makeWorld();
  w.addUser('a', { createdAt: OLD });
  w.addTeam('T', [['a', 'owner']], { pending: ['x'] });
  w.rc.a = fx('active');
  const view = await reconcile(w.deps, 'T');
  assert.equal(view.pendingCount, 1); // gedeckt: Einladung bleibt
  assert.equal((await row(w)).coveredBy, 'a');
  assert.deepEqual(w.removedMemberships, []);
});

test('UC-SUB-06 AC-42: Aufloesung scheitert -> Frist laeuft 15 min weiter, dann gelingt sie', async () => {
  const w = household();
  await w.deps.db.create('households', 'T', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
    graceEndsAt: new Date(w.clock.getTime() - H).toISOString(),
  });
  let fail = true;
  w.deps.dissolve = async (teamId, reason) => {
    if (fail) throw new Error('boom');
    w.dissolved.push([teamId, reason]);
  };
  w.rc.a = fx('expired');
  const view = await reconcile(w.deps, 'T');
  const retry = new Date(w.clock.getTime() + 15 * 60 * 1000).toISOString();
  assert.equal(view.graceEndsAt, retry);
  assert.equal((await row(w)).graceEndsAt, retry);
  assert.deepEqual(w.notified, []);
  fail = false;
  advance(w, 16 * 60 * 1000);
  assert.deepEqual(await reconcile(w.deps, 'T'), { dissolved: true });
  assert.deepEqual(w.dissolved, [['T', 'grace_expired']]);
});

test('UC-TEAM-12 AC-10: otherPayers zaehlt Zahler ausser dem Eigentuemer', async () => {
  const w = household();
  assert.equal((await reconcile(w.deps, 'T')).otherPayers, 0);
  w.users.b.labels = ['mealkatplus'];
  assert.equal((await reconcile(w.deps, 'T')).otherPayers, 1);
});

/** Frist des Haushalts ist abgelaufen (Zeile `households` mit vergangenem Fristende). */
const graceOver = (w) =>
  w.deps.db.create('households', 'T', {
    ownerId: 'a',
    memberIds: ['a', 'b'],
    coveredBy: null,
    graceEndsAt: new Date(w.clock.getTime() - H).toISOString(),
  });

test('UC-SUB-02 AC-27: ein Abo in der Frist beendet die Frist fuer alle', async () => {
  const w = household();
  await graceOver(w);
  // b hat in der Frist abgeschlossen; sein Server-Vermerk fehlt (sync scheiterte)
  w.addUser('b', { createdAt: OLD });
  w.rc.b = fx('active');
  delete w.rc.a;
  await w.deps.db.create('entitlements', 'b', {
    storeActive: false,
    storeCheckedAt: new Date(w.clock.getTime() - 60 * 1000).toISOString(),
  });
  const view = await reconcile(w.deps, 'T');
  assert.deepEqual(w.dissolved, []);
  assert.equal(view.coveredBy, 'b');
  assert.equal(view.graceEndsAt, null);
  assert.equal((await row(w)).graceEndsAt, null);
});

test('UC-SUB-02 AC-28: nach einem Abo in der Frist wird der Haushalt nicht aufgeloest', async () => {
  const w = household();
  delete w.rc.a;
  w.rc.b = fx('active');
  await graceOver(w);
  assert.notDeepEqual(await reconcile(w.deps, 'T'), { dissolved: true });
  advance(w, 5 * H);
  assert.notDeepEqual(await reconcile(w.deps, 'T'), { dissolved: true });
  assert.deepEqual(w.dissolved, []);
});

test('UC-SUB-02 AC-29: gescheiterter Vermerk loest trotzdem nicht auf', async () => {
  const w = household();
  await graceOver(w);
  // Eintrag von a ist veraltet (inaktiv, eben geprueft), RevenueCat meldet aktiv
  await w.deps.db.create('entitlements', 'a', {
    storeActive: false,
    storeCheckedAt: new Date(w.clock.getTime() - 60 * 1000).toISOString(),
  });
  const view = await reconcile(w.deps, 'T');
  assert.deepEqual(w.dissolved, []);
  assert.equal(view.coveredBy, 'a');
});

test('UC-SUB-02 AC-31: ausstehender Kauf haelt die Aufloesung nicht auf', async () => {
  const w = household();
  delete w.rc.a; // RevenueCat kennt den wartenden Kauf nicht
  await graceOver(w);
  assert.deepEqual(await reconcile(w.deps, 'T'), { dissolved: true });
  assert.deepEqual(w.dissolved, [['T', 'grace_expired']]);
});

test('Vor dem Fristende gilt die Stunden-Drossel, danach nicht', async () => {
  const w = household();
  await reconcile(w.deps, 'T'); // Zeile + Stand bei RevenueCat: 2 Abrufe (a, b)
  const base = w.rcCalls.length;
  await reconcile(w.deps, 'T');
  assert.equal(w.rcCalls.length, base); // gedrosselt
  await w.deps.db.update('households', 'T', {
    graceEndsAt: new Date(w.clock.getTime() - 1000).toISOString(),
  });
  await reconcile(w.deps, 'T');
  assert.equal(w.rcCalls.length, base + 2); // Fristende: beide frisch
});

test('UC-SUB-05 AC-23: Deckung nach dem Enddatum', async () => {
  const w = household();
  w.rc.a = fx('unsubscribed'); // endet 2026-12-20
  advance(w, 6 * 24 * H);
  const alone = await reconcile(w.deps, 'T');
  assert.equal(alone.coveredBy, null); // niemand deckt: es folgt die Frist
  const w2 = household({ b: { labels: ['mealkatplus'] } });
  w2.rc.a = fx('unsubscribed');
  advance(w2, 6 * 24 * H);
  assert.equal((await reconcile(w2.deps, 'T')).coveredBy, 'b'); // Label deckt
});

test('UC-SUB-05 AC-24: nach dem Ende beginnt fuer den Haushalt die Frist', async () => {
  const w = household();
  w.rc.a = fx('unsubscribed'); // endet 2026-12-20, gestern vorbei
  advance(w, 6 * 24 * H);
  const view = await reconcile(w.deps, 'T');
  const expected = new Date(w.clock.getTime() + 72 * H).toISOString();
  assert.equal(view.graceEndsAt, expected);
  assert.equal(w.notified[0].type, 'household_grace');
});
