import { isCovered } from './access.js';
import { refreshStore } from './account.js';
import { GRACE_HOURS, GRACE_RETRY_MS, HOUR_MS, TABLES } from './config.js';
import { readable } from './errors.js';
import { readPot, resetPot, securePot } from './pot.js';
import { upsert } from './rows.js';

/** Offene Mitgliedschaften und Einladungen des Teams loeschen (LK 4.1.5). */
async function dropOpenInvitations(deps, teamId, pending) {
  for (const m of pending) await deps.teams.deleteMembership(teamId, m.$id);
  const rows = await deps.db.list(TABLES.invitations, {
    eq: { senderTeamId: teamId },
  });
  for (const r of rows) await deps.db.remove(TABLES.invitations, r.$id);
}

/**
 * Gleicht einen Haushalt aus der Wahrheit ab (LK 4.1.5). Reihenfolge: Team lesen
 * (404 -> Nachzug der Aufloesung, V-2), Mitgliedschaften, Anspruch je bestaetigtem
 * Mitglied (RevenueCat nur bei Zeile > 1 h), dann Uebergang und `households`.
 * Gibt {gone:true}, {dissolved:true} oder die Sicht auf den Haushalt zurueck.
 * `deps.notify`, `deps.dissolve` und `deps.finishDissolution` sind injiziert
 * (Schritt 28/29).
 */
export async function reconcile(deps, teamId) {
  const now = deps.now();
  const team = await readable(() => deps.teams.get(teamId));
  if (!team) {
    await deps.finishDissolution(teamId);
    return { gone: true };
  }
  const all = await readable(() => deps.teams.memberships(teamId));
  const confirmed = all.filter((m) => m.confirm === true);
  const pending = all.filter((m) => m.confirm !== true);
  const prev = await readable(() => deps.db.get(TABLES.households, teamId));
  // Frist abgelaufen: jeden Zahler frisch fragen (GR-8, Entscheidung 8), die
  // Stunden-Drossel gilt nur davor. Hoechstens 6 Abrufe je ablaufendem Haushalt.
  const graceOver =
    !!prev?.graceEndsAt && Date.parse(prev.graceEndsAt) <= now.getTime();
  const accounts = await Promise.all(
    confirmed.map((m) => refreshStore(deps, m.userId, { force: graceOver }))
  );
  const cover = isCovered(accounts);
  const memberIds = confirmed.map((m) => m.userId);
  const ownerId =
    confirmed.find((m) => m.roles?.includes('owner'))?.userId ?? null;

  let graceEndsAt = prev?.graceEndsAt ?? null;
  let pendingCount = pending.length;
  let startedGrace = false;

  if (cover.coveredBy !== null) {
    // ungedeckt -> gedeckt: Frist weg, voller Topf (nur beim Wechsel).
    if (!prev || prev.coveredBy == null) await resetPot(deps.db, teamId, now);
    graceEndsAt = null;
  } else if (graceEndsAt) {
    if (Date.parse(graceEndsAt) <= now.getTime()) {
      // Deckung wurde oben erneut geprueft: weiter ungedeckt -> aufloesen.
      try {
        await deps.dissolve(teamId, 'grace_expired');
        return { dissolved: true };
      } catch (e) {
        // UC-SUB-06 FF-3: bis zur gelungenen Aufloesung gilt alles wie in der Frist.
        deps.log?.(`DISSOLVE_FAILED ${e?.code ?? ''}`);
        graceEndsAt = new Date(now.getTime() + GRACE_RETRY_MS).toISOString();
      }
    }
  } else if (confirmed.length > 1) {
    // gedeckt/neu -> ungedeckt mit mehr als einem Mitglied: Frist beginnt.
    graceEndsAt = new Date(now.getTime() + GRACE_HOURS * HOUR_MS).toISOString();
    startedGrace = true;
    await securePot(deps.db, teamId, now);
  } else if (pending.length > 0 || (prev?.pendingCount ?? 0) > 0) {
    // ungedeckt, allein, ohne Frist: offene Einladungen wegraeumen.
    await dropOpenInvitations(deps, teamId, pending);
    pendingCount = 0;
  }

  // Zuerst die Nachricht (ID ist idempotent), dann die Zeile: schlaegt das
  // Benachrichtigen fehl, beginnt der naechste Abgleich die Frist erneut.
  if (startedGrace) {
    await deps.notify({
      type: 'household_grace',
      teamId,
      recipients: memberIds,
      graceEndsAt,
    });
  }

  const keep =
    memberIds.length > 1 ||
    cover.coveredBy !== null ||
    pendingCount > 0 ||
    graceEndsAt !== null;
  if (keep) {
    await upsert(deps.db, TABLES.households, teamId, {
      ownerId,
      memberIds,
      pendingCount,
      ...cover,
      graceEndsAt,
    });
  } else if (prev) {
    await deps.db.remove(TABLES.households, teamId);
  }

  const pot = await readPot(deps.db, teamId);
  // Nur in der Sicht (nicht in `households`): zahlt ausser dem Eigentuemer jemand?
  const otherPayers = accounts.filter(
    (a) => a.userId !== ownerId && (a.store.active || a.label)
  ).length;
  return {
    teamId,
    ownerId,
    memberIds,
    memberCount: memberIds.length,
    pendingCount,
    ...cover,
    graceEndsAt,
    potMonth: pot?.month ?? null,
    potUsed: pot?.used ?? 0,
    otherPayers,
  };
}
