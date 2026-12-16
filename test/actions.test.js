import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handle } from '../src/main.js';
import { makeWorld, subscriber } from './support/fakes.js';

const fx = (n) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url)));
const OLD = '2025-01-01T00:00:00.000Z';
const call = (w, userId, body) =>
  handle(
    {
      trigger: 'http',
      headers: userId ? { 'x-appwrite-user-id': userId } : {},
      body,
    },
    w.deps
  );

/** Vertragsbeispiel der App (plus_function_payloads.dart): Zahler Anna im Haushalt. */
function contractWorld() {
  const w = makeWorld({ now: '2026-12-15T10:00:00.000Z' });
  w.addUser('user-1', { createdAt: '2026-12-06T10:00:00.000Z', name: 'Anna' });
  w.addUser('user-2', { createdAt: OLD });
  w.addTeam('team-1', [['user-1', 'owner'], ['user-2']], {
    pending: ['user-3'],
  });
  w.rc['user-1'] = subscriber({
    expires: '2027-12-15T10:00:00Z',
    original: '2026-12-01T09:00:00Z',
  });
  return w;
}

test('sync: Snapshot ist 1:1 die Form der App (access-snapshot.json)', async () => {
  const w = contractWorld();
  await w.deps.db.create('households', 'team-1', { coveredBy: 'user-1' });
  await w.deps.db.create('ai_usage', 'pot_team-1', {
    month: '202612',
    used: 7,
  });
  await w.deps.db.create('ai_usage', 'trial_user-1', { month: null, used: 3 });
  const out = await call(w, 'user-1', { action: 'sync' });
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, fx('access-snapshot'));
});

test('sync: ohne Haushalt, Label und Aufloesung -> household null (Vertragsform der App)', async () => {
  const w = makeWorld({ now: '2026-12-15T10:00:00.000Z' });
  w.addUser('u1', {
    createdAt: '2026-12-06T10:00:00.000Z',
    labels: ['mealkatplus'],
  });
  await w.deps.db.create('entitlements', 'u1', {
    lastDissolvedAt: '2026-12-10T08:00:00.000Z',
  });
  const out = await call(w, 'u1', { action: 'sync' });
  assert.deepEqual(out.body, fx('access-snapshot-ohne-haushalt'));
});

test('sync: Schluessel der Beispieldateien stimmen mit der App-Form ueberein', () => {
  const keys = (o, p = '') =>
    Object.entries(o).flatMap(([k, v]) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? keys(v, `${p}${k}.`)
        : [`${p}${k}`]
    );
  assert.deepEqual(
    keys(fx('access-snapshot')).sort(),
    [
      'account.label',
      'account.lastDissolvedAt',
      'account.storeFirstSeenAt',
      'account.store.active',
      'account.store.until',
      'account.store.willRenew',
      'account.trialEndsAt',
      'account.trialImportsUsed',
      'household.coverEndsAt',
      'household.coverSource',
      'household.coveredBy',
      'household.coveredByName',
      'household.graceEndsAt',
      'household.isOwner',
      'household.memberCount',
      'household.otherPayers',
      'household.pendingCount',
      'household.potMonth',
      'household.potUsed',
      'household.teamId',
      'ok',
      'serverNow',
    ].sort()
  );
});

test('sync: ohne x-appwrite-user-id -> UNAUTHENTICATED 401', async () => {
  const out = await call(contractWorld(), undefined, { action: 'sync' });
  assert.deepEqual(out, {
    status: 401,
    body: { ok: false, code: 'UNAUTHENTICATED' },
  });
});

test('sync: RevenueCat nicht lesbar -> SOURCE_UNAVAILABLE 503', async () => {
  const w = contractWorld();
  w.rc['user-1'] = 500;
  const out = await call(w, 'user-1', { action: 'sync' });
  assert.deepEqual(out, {
    status: 503,
    body: { ok: false, code: 'SOURCE_UNAVAILABLE' },
  });
});

test('sync: Teams nicht lesbar -> SOURCE_UNAVAILABLE 503', async () => {
  const w = contractWorld();
  w.deps.teams.userMemberships = async () => {
    throw new Error('down');
  };
  assert.equal((await call(w, 'user-1', { action: 'sync' })).status, 503);
});

test('sync: Haushalt der Person ist der beigetretene, nicht der eigene', async () => {
  const w = makeWorld();
  for (const u of ['me', 'o']) w.addUser(u, { createdAt: OLD });
  w.addTeam('own', [['me', 'owner']]);
  w.addTeam('joined', [['o', 'owner'], ['me']]);
  const out = await call(w, 'me', { action: 'sync' });
  assert.equal(out.body.household.teamId, 'joined');
  assert.equal(out.body.household.isOwner, false);
});

test('sync: previousTeamId aus dem Body wird ignoriert (nichts Fremdes abgleichen)', async () => {
  const w = makeWorld();
  for (const u of ['me', 'o', 'p']) w.addUser(u, { createdAt: OLD });
  w.addTeam('old', [['o', 'owner'], ['p']]);
  w.addTeam('new', [['me', 'owner']]);
  await call(w, 'me', { action: 'sync', previousTeamId: 'old' });
  assert.equal(await w.deps.db.get('households', 'old'), null);
});

test('sync: Team fehlt (Aufloesung laeuft) -> household null, Nachzug angestossen', async () => {
  const w = makeWorld();
  w.addUser('u1', { createdAt: OLD });
  const out = await call(w, 'u1', { action: 'sync' });
  assert.equal(out.body.household, null);
});

// ── Zahler-Wechsel (RP-SUB-02-05 Schritt 3) ─────────────────────────────────

const SUB = { expires: '2027-12-15T10:00:00Z' };

/** K1 zahlt und ist Eigentuemer von T (mit Mitglied M); K2 stellt das Abo danach wieder her. */
async function takeoverWorld({ k2InT = false } = {}) {
  const w = makeWorld({ now: '2026-12-15T10:00:00.000Z' });
  for (const u of ['k1', 'k2', 'm']) w.addUser(u, { createdAt: OLD });
  w.addTeam('T', k2InT ? [['k1', 'owner'], ['k2']] : [['k1', 'owner'], ['m']]);
  w.rc.k1 = subscriber(SUB);
  await call(w, 'k1', { action: 'sync' }); // K1 deckt T
  assert.equal((await w.deps.db.get('households', 'T')).coveredBy, 'k1');
  w.rc.k2 = subscriber(SUB);
  delete w.rc.k1; // RevenueCat meldet das Abo nur noch K2
  return w;
}

test('UC-SUB-02 AC-22: das bisherige Konto ist nicht mehr Zahler', async () => {
  const w = await takeoverWorld();
  await call(w, 'k2', { action: 'sync' });
  const out = await call(w, 'k1', { action: 'sync' });
  assert.equal(out.body.account.store.active, false);
});

test('UC-SUB-02 AC-23: der Haushalt des bisherigen Kontos kommt in die Frist', async () => {
  const w = await takeoverWorld();
  await call(w, 'k2', { action: 'sync' });
  const row = await w.deps.db.get('households', 'T');
  assert.equal(row.coveredBy ?? null, null);
  assert.equal(row.graceEndsAt, '2026-12-18T10:00:00.000Z');
  assert.deepEqual(
    w.notified.map((n) => [n.type, n.teamId]),
    [['household_grace', 'T']]
  );
});

test('UC-SUB-02 AC-24: zwei Konten im selben Haushalt - keine Unterbrechung', async () => {
  const w = await takeoverWorld({ k2InT: true });
  const out = await call(w, 'k2', { action: 'sync' });
  const row = await w.deps.db.get('households', 'T');
  assert.equal(row.coveredBy, 'k2');
  assert.equal(row.graceEndsAt ?? null, null);
  assert.equal(out.body.household.coveredBy, 'k2');
  assert.deepEqual(w.notified, []);
});

test('UC-SUB-02 AC-19: Vermerk nachholen ist idempotent', async () => {
  const w = await takeoverWorld();
  await call(w, 'k2', { action: 'sync' });
  const before = await w.deps.db.get('households', 'T');
  const first = await call(w, 'k2', { action: 'sync' });
  assert.equal(first.status, 200);
  assert.deepEqual(await w.deps.db.get('households', 'T'), before);
  assert.equal(w.notified.length, 1);
  assert.equal(w.tables.store_subscriptions.size, 1);
});

test('sync: Fehler bei den Haushalten des Vorbesitzers bricht nicht ab (TAKEOVER_FAILED)', async () => {
  const w = await takeoverWorld();
  const logs = [];
  w.deps.log = (m) => logs.push(m);
  const real = w.deps.teams.userMemberships;
  w.deps.teams.userMemberships = async (id) => {
    if (id === 'k1') throw new Error('down');
    return real(id);
  };
  const out = await call(w, 'k2', { action: 'sync' });
  assert.equal(out.status, 200);
  assert.equal(out.body.account.store.active, true);
  assert.ok(logs.some((m) => m.startsWith('TAKEOVER_FAILED')));
});

test('sync: Body-Felder zu Vorbesitzern oder Teams werden ignoriert', async () => {
  const w = await takeoverWorld();
  const out = await call(w, 'm', {
    action: 'sync',
    previousHolders: ['k1'],
    holderId: 'k1',
    teamId: 'T',
  });
  assert.equal(out.status, 200);
  assert.equal(out.body.account.store.active, false);
  assert.equal((await w.deps.db.get('households', 'T')).coveredBy, 'k1');
});

// ── inviteStatus ────────────────────────────────────────────────────────────

function inviteWorld() {
  const w = makeWorld();
  for (const u of ['o', 'm', 'd']) w.addUser(u, { createdAt: OLD });
  w.addTeam('T', [['o', 'owner'], ['m']], { pending: ['d'] });
  return w;
}
const inviteRow = (w) =>
  w.deps.db.create('invitations', 'i1', {
    senderTeamId: 'T',
    recipientAuthId: 'd',
    status: 'pending',
  });

test('UC-SUB-06 AC-38: Einladungsstatus (Frist, gedeckt, Haushalt aufgelöst)', async () => {
  const w = inviteWorld();
  await inviteRow(w);
  const ask = () => call(w, 'd', { action: 'inviteStatus', teamId: 'T' });

  await w.deps.db.create('households', 'T', {
    coveredBy: 'o',
    graceEndsAt: null,
  });
  assert.deepEqual((await ask()).body, { ok: true, state: 'covered' });

  const grace = new Date(w.clock.getTime() + 3600e3).toISOString();
  await w.deps.db.update('households', 'T', {
    coveredBy: null,
    graceEndsAt: grace,
  });
  assert.deepEqual((await ask()).body, {
    ok: true,
    state: 'grace',
    graceEndsAt: grace,
  });

  delete w.teams.T; // aufgeloest
  assert.deepEqual((await ask()).body, { ok: true, state: 'gone' });
});

test('UC-TEAM-12 AC-8: Einladung in aufgelösten Haushalt zeigt gone', async () => {
  const w = inviteWorld();
  await inviteRow(w);
  delete w.teams.T;
  delete w.memberships.T; // Team samt Mitgliedschaften weg, nur die Einladungszeile bleibt
  const out = await call(w, 'd', { action: 'inviteStatus', teamId: 'T' });
  assert.deepEqual(out.body, { ok: true, state: 'gone' });
});

test('inviteStatus: Mitglied (offen) ohne Einladungszeile ist berechtigt', async () => {
  const w = inviteWorld();
  assert.equal(
    (await call(w, 'd', { action: 'inviteStatus', teamId: 'T' })).status,
    200
  );
});

test('inviteStatus: ohne Mitgliedschaft und Einladung -> NOT_INVITED 403', async () => {
  const w = inviteWorld();
  w.addUser('x', { createdAt: OLD });
  const out = await call(w, 'x', { action: 'inviteStatus', teamId: 'T' });
  assert.deepEqual(out, {
    status: 403,
    body: { ok: false, code: 'NOT_INVITED' },
  });
  // auch fuer ein unbekanntes Team ohne Einladungszeile
  assert.equal(
    (await call(w, 'x', { action: 'inviteStatus', teamId: 'NOPE' })).status,
    403
  );
});

test('inviteStatus: Einladung einer anderen Person oder eines anderen Teams zaehlt nicht', async () => {
  const w = inviteWorld();
  w.addUser('x', { createdAt: OLD });
  await w.deps.db.create('invitations', 'i9', {
    senderTeamId: 'T',
    recipientAuthId: 'y',
    status: 'pending',
  });
  await w.deps.db.create('invitations', 'i8', {
    senderTeamId: 'U',
    recipientAuthId: 'x',
    status: 'pending',
  });
  assert.equal(
    (await call(w, 'x', { action: 'inviteStatus', teamId: 'T' })).status,
    403
  );
});

test('inviteStatus: ohne teamId -> BAD_REQUEST 400', async () => {
  const w = inviteWorld();
  assert.equal((await call(w, 'd', { action: 'inviteStatus' })).status, 400);
});

test('sync: eigenes Plus ohne Haushalt liefert den persoenlichen Topf (account.personalPot)', async () => {
  const w = makeWorld({ now: '2026-12-15T10:00:00.000Z' });
  w.addUser('u1', { createdAt: OLD, labels: ['mealkatplus'] });
  await w.deps.db.create('ai_usage', 'pot_u1', { month: '202612', used: 4 });
  const out = await call(w, 'u1', { action: 'sync' });
  assert.equal(out.body.household, null);
  assert.deepEqual(out.body.account.personalPot, { month: '202612', used: 4 });
});

test('sync: mit Haushalt kein personalPot, ohne Topf-Zeile ebenfalls nicht', async () => {
  const w = contractWorld();
  await w.deps.db.create('ai_usage', 'pot_user-1', {
    month: '202612',
    used: 4,
  });
  const out = await call(w, 'user-1', { action: 'sync' });
  assert.ok(out.body.household);
  assert.equal('personalPot' in out.body.account, false);
  const w2 = makeWorld({ now: '2026-12-15T10:00:00.000Z' });
  w2.addUser('u2', { createdAt: OLD, labels: ['mealkatplus'] });
  const out2 = await call(w2, 'u2', { action: 'sync' });
  assert.equal('personalPot' in out2.body.account, false);
});
