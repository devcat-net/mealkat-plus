import { trialEnd } from './access.js';
import { PLUS_LABEL, STORE_TTL_MS, TABLES } from './config.js';
import { readable } from './errors.js';
import { fetchStore } from './revenuecat.js';
import { upsert } from './rows.js';

/**
 * Konto-Stand (LK 4.1.1): Store-Anspruch aus `entitlements` (Drossel: hoechstens
 * stuendlich bei RevenueCat, ausser `force`, das `sync` setzt), Testzeit-Ende und
 * Label immer frisch aus `users.get`. Quelle nicht lesbar -> SOURCE_UNAVAILABLE.
 * Gibt zurueck: {userId, name, label, trialEndsAt, store:{active, until, willRenew},
 * storeFirstSeenAt, lastDissolvedAt}.
 */
export async function refreshStore(deps, userId, { force = false } = {}) {
  const now = deps.now();
  const user = await readable(() => deps.users.get(userId));
  const row = await readable(() => deps.db.get(TABLES.entitlements, userId));

  const fresh =
    !!row?.storeCheckedAt &&
    now.getTime() - Date.parse(row.storeCheckedAt) < STORE_TTL_MS;
  let s;
  if (!force && fresh) {
    s = {
      storeActive: !!row.storeActive,
      storeUntil: row.storeUntil ?? null,
      storeWillRenew: !!row.storeWillRenew,
      storeFirstSeenAt: row.storeFirstSeenAt ?? null,
    };
  } else {
    const rc = await fetchStore(deps.fetch, deps.revenueCatKey, userId, now);
    const { subscriptions: _subs, ...rest } = rc;
    s = {
      ...rest,
      // Zwischenstand (Schritt 1): Schritt 2 rechnet nur eigene Abschluesse.
      storeFirstSeenAt:
        row?.storeFirstSeenAt ??
        rc.subscriptions.map((x) => x.originalPurchaseDate).sort()[0] ??
        null,
    };
    await readable(() =>
      upsert(deps.db, TABLES.entitlements, userId, {
        ...s,
        storeCheckedAt: now.toISOString(),
      })
    );
  }
  return {
    userId,
    name: user.name || null,
    label: (user.labels ?? []).includes(PLUS_LABEL),
    trialEndsAt: trialEnd(user.$createdAt),
    store: {
      active: s.storeActive,
      until: s.storeUntil,
      willRenew: s.storeWillRenew,
    },
    storeFirstSeenAt: s.storeFirstSeenAt,
    lastDissolvedAt: row?.lastDissolvedAt ?? null,
  };
}
