import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/main.js';
import { actions } from '../src/actions.js';

function spyDeps() {
  const calls = [];
  return {
    calls,
    log: () => {},
    jobs: {
      event: async (name) => calls.push(['event', name]),
      schedule: async () => calls.push(['schedule']),
    },
  };
}

test('Weiche: http ohne x-appwrite-user-id -> UNAUTHENTICATED 401', async () => {
  const out = await handle(
    { trigger: 'http', body: { action: 'sync' } },
    spyDeps()
  );
  assert.deepEqual(out, {
    status: 401,
    body: { ok: false, code: 'UNAUTHENTICATED' },
  });
});

test('Weiche: http fuehrt die Aktion mit der Identitaet aus dem Header aus', async () => {
  actions.__probe = async (_deps, userId, body) => ({ userId, echo: body.x });
  try {
    const out = await handle(
      {
        trigger: 'http',
        headers: { 'x-appwrite-user-id': 'u1' },
        body: { action: '__probe', x: 1, userId: 'evil' },
      },
      spyDeps()
    );
    assert.deepEqual(out, {
      status: 200,
      body: { ok: true, userId: 'u1', echo: 1 },
    });
  } finally {
    delete actions.__probe;
  }
});

test('Weiche: unbekannte Aktion -> BAD_REQUEST 400', async () => {
  const out = await handle(
    {
      trigger: 'http',
      headers: { 'x-appwrite-user-id': 'u1' },
      body: { action: 'nope' },
    },
    spyDeps()
  );
  assert.equal(out.status, 400);
  assert.equal(out.body.code, 'BAD_REQUEST');
});

test('Weiche: Prototyp-Namen loesen nie eine Aktion auf (kein Geheimnis-Leck)', async () => {
  for (const action of [
    'constructor',
    'toString',
    '__proto__',
    'hasOwnProperty',
    'valueOf',
  ]) {
    const deps = { ...spyDeps(), revenueCatKey: 'sk_SECRET' };
    const out = await handle(
      {
        trigger: 'http',
        headers: { 'x-appwrite-user-id': 'u1' },
        body: { action },
      },
      deps
    );
    assert.equal(out.status, 400, action);
    assert.equal(out.body.code, 'BAD_REQUEST', action);
    assert.ok(!JSON.stringify(out).includes('sk_SECRET'), action);
  }
});

test('Weiche: Ereignis und Zeitplan fuehren nur Abgleiche aus', async () => {
  const deps = spyDeps();
  await handle(
    { trigger: 'event', headers: { 'x-appwrite-event': 'teams.t1.delete' } },
    deps
  );
  await handle({ trigger: 'schedule' }, deps);
  assert.deepEqual(deps.calls, [['event', 'teams.t1.delete'], ['schedule']]);
});

test('Weiche: vorgetaeuschter Ausloeser aendert nichts (Aktion im Body wird ignoriert)', async () => {
  let ran = false;
  actions.__probe = async () => {
    ran = true;
    return {};
  };
  try {
    const deps = spyDeps();
    const out = await handle(
      {
        trigger: 'event',
        headers: {
          'x-appwrite-user-id': 'u1',
          'x-appwrite-event': 'teams.t1.delete',
        },
        body: { action: '__probe' },
      },
      deps
    );
    assert.equal(out.status, 200);
    assert.equal(ran, false);
    // Umgekehrt: ohne Nutzer kein http-Weg, egal was im Body steht.
    const out2 = await handle(
      { trigger: 'http', body: { action: '__probe' } },
      deps
    );
    assert.equal(out2.status, 401);
    assert.equal(ran, false);
  } finally {
    delete actions.__probe;
  }
});

test('Weiche: fremder oder fehlender Ausloeser -> BAD_REQUEST', async () => {
  for (const trigger of [undefined, 'email', 'HTTP']) {
    assert.equal((await handle({ trigger }, spyDeps())).status, 400);
  }
});

test('Weiche: unerwarteter Fehler -> SERVER_ERROR 500 ohne Meldung im Log', async () => {
  const logged = [];
  const deps = { ...spyDeps(), log: (m) => logged.push(m) };
  actions.__boom = async () => {
    throw Object.assign(new Error('row abc123 missing'), { code: 500 });
  };
  try {
    const out = await handle(
      {
        trigger: 'http',
        headers: { 'x-appwrite-user-id': 'u1' },
        body: { action: '__boom' },
      },
      deps
    );
    assert.deepEqual(out, {
      status: 500,
      body: { ok: false, code: 'SERVER_ERROR' },
    });
    assert.ok(!logged.join().includes('abc123'));
  } finally {
    delete actions.__boom;
  }
});
