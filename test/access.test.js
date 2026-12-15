import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveLevel, trialEnd, potRest, isCovered } from '../src/access.js';

// Gemeinsame Falltabelle mit der App (byte-gleiche Kopie, LK 6).
const { cases } = JSON.parse(
  readFileSync(new URL('./fixtures/stufen-faelle.json', import.meta.url))
);

for (const c of cases) {
  test(`Stufen-Regel: ${c.name}`, () => {
    const got = resolveLevel(c.snapshot, c.now);
    assert.equal(got.level, c.expect.level);
    assert.deepEqual(got.quota, c.expect.quota);
  });
}

const account = (over = {}) => ({
  trialEndsAt: null,
  store: { active: false, until: null, willRenew: false },
  label: false,
  trialImportsUsed: 0,
  lastDissolvedAt: null,
  storeFirstSeenAt: null,
  ...over,
});
const solo = (acc) => ({ serverNow: 'x', account: acc, household: null });

test('UC-SUB-08 AC-1: Testzeit beginnt am Server mit $createdAt', () => {
  assert.equal(
    trialEnd('2026-12-01T10:00:00.000Z'),
    '2026-12-15T10:00:00.000Z'
  );
});

test('UC-SUB-08 AC-24: Altkonto, Testzeit aus $createdAt', () => {
  const end = trialEnd('2025-01-01T00:00:00.000Z');
  const got = resolveLevel(
    solo(account({ trialEndsAt: end })),
    '2026-12-15T12:00:00.000Z'
  );
  assert.equal(got.level, 'recipeBook');
});

test('UC-SUB-08 AC-6: Testzeit hängt am Konto, nicht an der Adresse', () => {
  // Eingabe ist allein $createdAt: ein neues Konto mit gleicher Adresse hat ein
  // neues $createdAt und damit eine neue Testzeit; das alte Konto behält seine.
  const old = trialEnd('2026-11-01T00:00:00.000Z');
  const fresh = trialEnd('2026-12-14T00:00:00.000Z');
  const now = '2026-12-15T12:00:00.000Z';
  assert.equal(
    resolveLevel(solo(account({ trialEndsAt: old })), now).level,
    'recipeBook'
  );
  assert.equal(
    resolveLevel(solo(account({ trialEndsAt: fresh })), now).level,
    'trial'
  );
});

test('UC-SUB-08 AC-3: Neuinstallation bringt keine neue Testzeit (Stand am Server)', () => {
  const snap = solo(account({ trialEndsAt: '2026-12-01T00:00:00.000Z' }));
  // Der Stand liegt am Server: jeder spätere Abruf (auch neues Gerät) gibt dasselbe.
  for (const now of ['2026-12-15T12:00:00.000Z', '2027-03-01T00:00:00.000Z']) {
    assert.equal(resolveLevel(snap, now).level, 'recipeBook');
  }
});

test('UC-SUB-04 AC-45: Frist ohne neuen Topf', () => {
  assert.deepEqual(
    potRest(
      'grace',
      { month: '202603', used: 150 },
      '2026-04-01T08:00:00.000Z'
    ),
    { kind: 'pot', used: 150, limit: 150, remaining: 0 }
  );
  assert.deepEqual(
    potRest(
      'covered',
      { month: '202603', used: 150 },
      '2026-04-01T08:00:00.000Z'
    ),
    { kind: 'pot', used: 0, limit: 150, remaining: 150 }
  );
});

test('UC-SUB-04 AC-50: nie gedeckt, Rest 0', () => {
  assert.equal(potRest('grace', null, '2026-12-15T12:00:00.000Z').remaining, 0);
  assert.equal(
    potRest('covered', null, '2026-12-15T12:00:00.000Z').remaining,
    150
  );
});

test('isCovered: Store-Zahler vor Label, Testzeit deckt nie', () => {
  const m = (userId, over = {}) => ({
    userId,
    name: userId,
    label: false,
    store: { active: false, until: null, willRenew: false },
    ...over,
  });
  assert.equal(isCovered([m('a'), m('b')]).coveredBy, null);
  const both = isCovered([
    m('a', { label: true }),
    m('b', { store: { active: true, until: null, willRenew: true } }),
  ]);
  assert.deepEqual(
    [both.coveredBy, both.coverSource, both.coveredByName, both.coverEndsAt],
    ['b', 'store', 'b', null]
  );
  const lbl = isCovered([m('a', { label: true })]);
  assert.deepEqual([lbl.coverSource, lbl.coveredByName], ['label', null]);
  const ending = isCovered([
    m('a', {
      store: {
        active: true,
        until: '2026-12-20T00:00:00.000Z',
        willRenew: false,
      },
    }),
  ]);
  assert.equal(ending.coverEndsAt, '2026-12-20T00:00:00.000Z');
});
