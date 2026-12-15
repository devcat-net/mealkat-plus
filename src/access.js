import {
  DAY_MS,
  POT_MONTHLY_LIMIT,
  TRIAL_DAYS,
  TRIAL_IMPORT_LIMIT,
} from './config.js';

/** `YYYYMM` des Zeitpunkts in UTC (Topf-Monat, LK 4.1.3). */
export function potMonthOf(now) {
  const d = new Date(now);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Ende der Testzeit: `$createdAt` + 14 x 24 h (UC-SUB-08 AC-1). */
export function trialEnd(createdAt) {
  return new Date(Date.parse(createdAt) + TRIAL_DAYS * DAY_MS).toISOString();
}

const quota = (kind, used, limit) => ({
  kind,
  used,
  limit,
  remaining: Math.max(0, limit - used),
});

/**
 * Rest im Topf (LK 4.1.3). `row` = {month, used} oder null.
 * - covered: Zeile im aktuellen Monat ? 150 - used : 150
 * - grace:   Zeile im aktuellen Monat ? 150 - used : 0 (nie gedeckt, kein neuer Topf)
 * - trial:   10 - used (row.used = KI-Importe der Testzeit)
 */
export function potRest(kind, row, now) {
  if (kind === 'trial') {
    return quota('trial', row?.used ?? 0, TRIAL_IMPORT_LIMIT);
  }
  const current = row?.month === potMonthOf(now);
  const fallback = kind === 'grace' ? POT_MONTHLY_LIMIT : 0;
  return quota('pot', current ? row.used : fallback, POT_MONTHLY_LIMIT);
}

/**
 * Stufe und Kontingent nach LK 4.1.4 (erste zutreffende Zeile), gleiche Tabelle
 * wie die App (`access_level_resolver.dart`); `test/fixtures/stufen-faelle.json`
 * ist der gemeinsame Vertrag. `snapshot` hat die Form des AccessSnapshot.
 */
export function resolveLevel(snapshot, now) {
  if (!snapshot) return { level: 'unknown', quota: null };
  const { account, household: h } = snapshot;
  const t = new Date(now).getTime();
  const inGrace = !!h?.graceEndsAt && Date.parse(h.graceEndsAt) > t;
  const potRow = h ? { month: h.potMonth, used: h.potUsed } : null;

  if (account.store.active || account.label) {
    return { level: 'plus', quota: potRest('covered', potRow, now) };
  }
  if (h?.coveredBy != null && h.memberCount > 1) {
    return {
      level: 'plusViaHousehold',
      quota: potRest('covered', potRow, now),
    };
  }
  const hadStore = !!account.storeFirstSeenAt;
  if (account.trialEndsAt && t < Date.parse(account.trialEndsAt) && !hadStore) {
    return {
      level: 'trial',
      quota: inGrace
        ? potRest('grace', potRow, now)
        : potRest('trial', { used: account.trialImportsUsed }, now),
    };
  }
  if (inGrace) {
    return { level: 'graceViaHousehold', quota: potRest('grace', potRow, now) };
  }
  return { level: 'recipeBook', quota: null };
}

/**
 * Deckung eines Haushalts (LK 4.1.4): ein bestaetigtes Mitglied hat Store oder
 * Label; eine Testzeit deckt nie. Store-Zahler haben Vorrang (Name fuer
 * "bezahlt von"). `coverEndsAt` nur ohne Label und wenn kein Zahler verlaengert.
 * members: [{userId, name, label, store:{active, until, willRenew}}]
 */
export function isCovered(members) {
  const payers = members.filter((m) => m.store.active);
  const labelled = members.filter((m) => m.label);
  const payer = payers[0] ?? labelled[0];
  if (!payer) {
    return {
      coveredBy: null,
      coverSource: null,
      coveredByName: null,
      coverEndsAt: null,
    };
  }
  const renews = payers.some((m) => m.store.willRenew);
  const open = labelled.length > 0 || renews;
  const untils = payers.map((m) => m.store.until);
  const bounded = !open && untils.length > 0 && untils.every(Boolean);
  return {
    coveredBy: payer.userId,
    coverSource: payers[0] ? 'store' : 'label',
    coveredByName: payers[0] ? (payer.name ?? null) : null,
    coverEndsAt: bounded
      ? untils.reduce((a, b) => (Date.parse(a) > Date.parse(b) ? a : b))
      : null,
  };
}
