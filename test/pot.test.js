import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readPot, resetPot, securePot } from '../src/pot.js';
import { makeWorld } from './support/fakes.js';

const NOW = new Date('2026-12-15T12:00:00.000Z');

test('Topf: resetPot legt voll an oder setzt zurueck (used 0, Monat jetzt)', async () => {
  const w = makeWorld();
  await resetPot(w.deps.db, 'T', NOW);
  assert.deepEqual(await readPot(w.deps.db, 'T'), { month: '202612', used: 0 });
  await w.deps.db.update('ai_usage', 'pot_T', { used: 90, month: '202611' });
  await resetPot(w.deps.db, 'T', NOW);
  assert.deepEqual(await readPot(w.deps.db, 'T'), { month: '202612', used: 0 });
});

test('Topf: securePot behaelt den laufenden Monat, sonst used 0', async () => {
  const w = makeWorld();
  assert.deepEqual(await securePot(w.deps.db, 'T', NOW), {
    month: '202612',
    used: 0,
  });
  await w.deps.db.update('ai_usage', 'pot_T', { used: 40 });
  assert.equal((await securePot(w.deps.db, 'T', NOW)).used, 40);
  await w.deps.db.update('ai_usage', 'pot_T', { month: '202611', used: 150 });
  assert.deepEqual(await securePot(w.deps.db, 'T', NOW), {
    month: '202612',
    used: 0,
  });
});

test('Topf: 409 beim gleichzeitigen Anlegen -> neu lesen statt scheitern', async () => {
  const w = makeWorld();
  const db = w.deps.db;
  const realCreate = db.create;
  db.create = async (t, id, data) => {
    // ein anderer Lauf war schneller
    await realCreate(t, id, { month: '202612', used: 5 });
    return realCreate(t, id, data);
  };
  await securePot(db, 'T', NOW);
  assert.equal((await readPot(db, 'T')).month, '202612');
});
