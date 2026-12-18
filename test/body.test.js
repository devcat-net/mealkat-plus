import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readBody } from '../src/main.js';

// Wie die Open-Runtimes-Anfrage: `bodyJson` parst `bodyText` und wirft bei leerem Body.
const req = (bodyText) => ({
  bodyText,
  get bodyJson() {
    return JSON.parse(bodyText);
  },
});

test('MEAL-92 K-1: leerer Body (Zeitplan-Lauf) gilt als {}', () => {
  assert.deepEqual(readBody(req('')), {});
  assert.deepEqual(readBody(req('  ')), {});
});

test('MEAL-92 K-2: JSON-Body wird gelesen', () => {
  assert.deepEqual(readBody(req('{"action":"sync"}')), { action: 'sync' });
});

test('MEAL-92 K-3: kaputter Body wirft (Aufrufer antwortet BAD_REQUEST)', () => {
  assert.throws(() => readBody(req('{kaputt')), SyntaxError);
});
