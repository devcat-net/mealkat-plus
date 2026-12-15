import { potMonthOf } from './access.js';
import { TABLES } from './config.js';
import { upsert } from './rows.js';

// Zeilen in `ai_usage` (LK 4.1.3): trial_<userId> und pot_<teamId>.
export const potId = (teamId) => `pot_${teamId}`;
export const trialId = (userId) => `trial_${userId}`;

/** Topf-Zeile {month, used} oder null. */
export async function readPot(db, teamId) {
  const r = await db.get(TABLES.aiUsage, potId(teamId));
  return r ? { month: r.month ?? null, used: r.used ?? 0 } : null;
}

/** KI-Importe der Testzeit des Kontos. */
export async function readTrialUsed(db, userId) {
  return (await db.get(TABLES.aiUsage, trialId(userId)))?.used ?? 0;
}

/** Ungedeckt -> gedeckt: voller Topf (used = 0, month = jetzt). */
export async function resetPot(db, teamId, now) {
  await upsert(db, TABLES.aiUsage, potId(teamId), {
    month: potMonthOf(now),
    used: 0,
  });
}

/**
 * Gedeckt -> ungedeckt: Zeile des laufenden Monats sichern (UC-SUB-04 AC-50).
 * Eine Zeile des laufenden Monats bleibt unveraendert; sonst used = 0.
 * Gleichzeitig angelegt (409) -> neu lesen.
 */
export async function securePot(db, teamId, now) {
  const month = potMonthOf(now);
  const row = await readPot(db, teamId);
  if (row?.month === month) return row;
  await upsert(db, TABLES.aiUsage, potId(teamId), { month, used: 0 });
  return { month, used: 0 };
}
