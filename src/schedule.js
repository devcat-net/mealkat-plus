import { refreshStore } from './account.js';
import { HOUR_MS, STORE_TTL_MS, TABLES } from './config.js';
import { reconcile } from './reconcile.js';

/** Zahler je Lauf bei RevenueCat; der Rest folgt im naechsten Lauf (LK 4.1.5). */
export const PAYER_LIMIT = 50;

/** Gleicht Teams einzeln ab; ein Fehler stoppt die uebrigen nicht, der naechste Lauf wiederholt. */
async function each(deps, teamIds) {
  let done = 0;
  for (const teamId of teamIds) {
    try {
      await reconcile(deps, teamId);
      done++;
    } catch (e) {
      deps.log?.(`RECONCILE_FAILED ${e?.code ?? ''}`);
    }
  }
  return done;
}

/** Aenderung des Store-Anspruchs, die ein Abgleich der Teams braucht. */
const storeKey = (r) =>
  [r?.storeActive, r?.storeUntil, r?.storeWillRenew].join();

/**
 * Zeitplan-Lauf (alle 15 Minuten, Timeout 300 s): Frist-Ende, Zahler-Pruefung, in der
 * ersten Viertelstunde jeder Stunde der Rueckfall-Durchlauf. Rechnet nur aus der
 * Wahrheit. Gibt die Zaehler zurueck (Tests, Log).
 */
export async function runSchedule(deps) {
  const now = deps.now();
  const out = { grace: 0, payers: 0, sweep: 0 };

  // 1. Frist abgelaufen: reconcile prueft die Deckung erneut, dann Aufloesen.
  const due = await deps.db.list(TABLES.households, {
    lt: { graceEndsAt: now.toISOString() },
  });
  out.grace = await each(
    deps,
    due.map((r) => r.$id)
  );

  // 2. Zahler mit veraltetem Store-Stand (hoechstens 50 je Lauf).
  const stale = await deps.db.list(TABLES.entitlements, {
    eq: { storeActive: true },
    lt: {
      storeCheckedAt: new Date(now.getTime() - STORE_TTL_MS).toISOString(),
    },
    limit: PAYER_LIMIT,
  });
  for (const before of stale) {
    try {
      await refreshStore(deps, before.$id);
      const after = await deps.db.get(TABLES.entitlements, before.$id);
      if (storeKey(before) === storeKey(after)) continue;
      const teams = (await deps.teams.userMemberships(before.$id))
        .filter((m) => m.confirm === true)
        .map((m) => m.teamId);
      await each(deps, teams);
      out.payers++;
    } catch (e) {
      deps.log?.(`PAYER_FAILED ${e?.code ?? ''}`);
    }
  }

  // 3. Rueckfall-Durchlauf, erster Lauf der Stunde.
  if (now.getUTCMinutes() < 15) {
    const known = new Set(
      (await deps.db.list(TABLES.households)).map((r) => r.$id)
    );
    // Rollout: Teams mit mehr als einer Person ohne Zeile (`total` = Mitglieder).
    // ponytail: Durchlauf ueber alle Teams, Teilung mit Cursor ab etwa 2.000 Teams.
    const unseen = (await deps.teams.list())
      .filter((t) => t.total > 1 && !known.has(t.$id))
      .map((t) => t.$id);
    out.sweep = await each(deps, [...known, ...unseen]);
  }
  return out;
}
