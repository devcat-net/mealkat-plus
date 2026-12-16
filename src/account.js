import { trialEnd } from './access.js';
import { PLUS_LABEL, STORE_TTL_MS, TABLES } from './config.js';
import { readable, sourceUnavailable } from './errors.js';
import { fetchStore, subscriptionRowId } from './revenuecat.js';
import { upsert } from './rows.js';

/**
 * Pflegt `store_subscriptions` fuer die Abos des Kontos (LK 4.1.2): fehlende Zeile
 * -> eigener Abschluss (409 -> neu lesen); anderer Halter -> Halter wird `userId`,
 * der alte Halter ist Vorbesitzer. Gibt die Vorbesitzer, den fruehesten eigenen
 * Abschluss (`purchaserId = userId`) und die noch umzuschreibenden Zeilen zurueck;
 * der Halter wird erst nach dem Upsert der `entitlements` umgeschrieben, damit ein
 * Wiederholen nach einem Fehler den Vorbesitzer erneut erkennt.
 */
async function trackSubscriptions(deps, userId, subscriptions) {
  const previousHolders = new Set();
  const rewrites = [];
  let firstOwn = null;
  for (const { key, originalPurchaseDate } of subscriptions) {
    const id = subscriptionRowId(key);
    let row = await readable(() => deps.db.get(TABLES.storeSubscriptions, id));
    if (!row) {
      row = { purchaserId: userId, holderId: userId };
      try {
        await deps.db.create(TABLES.storeSubscriptions, id, row);
      } catch (e) {
        if (e?.code !== 409) throw sourceUnavailable();
        // gleichzeitig angelegt: die vorhandene Zeile gilt
        row = await readable(() => deps.db.get(TABLES.storeSubscriptions, id));
      }
    }
    if (row.holderId !== userId) {
      previousHolders.add(row.holderId);
      rewrites.push(id); // erst nach dem Upsert der entitlements schreiben
    }
    if (
      row.purchaserId === userId &&
      (!firstOwn || originalPurchaseDate < firstOwn)
    ) {
      firstOwn = originalPurchaseDate;
    }
  }
  return { previousHolders: [...previousHolders], firstOwn, rewrites };
}

/**
 * Konto-Stand (LK 4.1.1): Store-Anspruch aus `entitlements` (Drossel: hoechstens
 * stuendlich bei RevenueCat, ausser `force`, das `sync` setzt), Testzeit-Ende und
 * Label immer frisch aus `users.get`. Quelle nicht lesbar -> SOURCE_UNAVAILABLE.
 * Gibt zurueck: {userId, name, label, trialEndsAt, store:{active, until, willRenew},
 * storeFirstSeenAt, lastDissolvedAt, previousHolders}.
 */
export async function refreshStore(
  deps,
  userId,
  { force = false, inner = false } = {}
) {
  const now = deps.now();
  const user = await readable(() => deps.users.get(userId));
  const row = await readable(() => deps.db.get(TABLES.entitlements, userId));

  const fresh =
    !!row?.storeCheckedAt &&
    now.getTime() - Date.parse(row.storeCheckedAt) < STORE_TTL_MS;
  let s;
  let previousHolders = [];
  if (!force && fresh) {
    s = {
      storeActive: !!row.storeActive,
      storeUntil: row.storeUntil ?? null,
      storeWillRenew: !!row.storeWillRenew,
      storeFirstSeenAt: row.storeFirstSeenAt ?? null,
    };
  } else {
    const { subscriptions, ...rc } = await fetchStore(
      deps.fetch,
      deps.revenueCatKey,
      userId,
      now
    );
    // Der innere Abruf fuer einen Vorbesitzer verfolgt keine Halter weiter.
    const tracked = inner
      ? { previousHolders, firstOwn: null, rewrites: [] }
      : await trackSubscriptions(deps, userId, subscriptions);
    previousHolders = tracked.previousHolders;
    s = {
      ...rc,
      storeFirstSeenAt: row?.storeFirstSeenAt ?? tracked.firstOwn,
    };
    await readable(() =>
      upsert(deps.db, TABLES.entitlements, userId, {
        ...s,
        storeCheckedAt: now.toISOString(),
      })
    );
    for (const id of tracked.rewrites) {
      await readable(() =>
        deps.db.update(TABLES.storeSubscriptions, id, { holderId: userId })
      );
    }
    // Der Vorbesitzer traegt den Verlust sofort in seinen `entitlements`; ein
    // Fehler hier bricht nichts ab, der Zeitplan holt ihn nach.
    for (const holder of previousHolders) {
      try {
        await refreshStore(deps, holder, { force: true, inner: true });
      } catch (e) {
        deps.log?.(`TAKEOVER_REFRESH_FAILED ${e?.code ?? ''}`);
        // Drossel aufheben, damit der naechste Abruf des Vorbesitzers nicht
        // bis zu 1 h auf dem alten Stand bleibt; scheitert auch das, nur loggen.
        try {
          await upsert(deps.db, TABLES.entitlements, holder, {
            storeCheckedAt: null,
          });
        } catch (_) {
          deps.log?.('TAKEOVER_RESET_FAILED');
        }
      }
    }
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
    previousHolders,
  };
}
