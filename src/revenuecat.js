import { createHash } from 'node:crypto';

import { ENTITLEMENT_ID } from './config.js';
import { sourceUnavailable } from './errors.js';

const BASE = 'https://api.revenuecat.com/v1/subscribers/';

const iso = (v) => (v ? new Date(v).toISOString() : null);

/**
 * Regel V-3 (Messprotokoll) auf die Antwort von GET /v1/subscribers/<id>:
 * - Entitlement fehlt -> inaktiv
 * - expires_date null (lebenslang) -> aktiv, until null
 * - expires_date > jetzt -> aktiv, until = expires_date
 * - abgelaufen, grace_period_expires_date > jetzt -> aktiv (Nachversuch, GR-11), until = Grace-Ende
 * - sonst inaktiv, until = expires_date
 * storeWillRenew: Abo des Entitlements ohne unsubscribe_detected_at/refunded_at.
 * subscriptions: alle nicht erstatteten Abos als {key, originalPurchaseDate}; der
 * Schluessel ist `<store>:<product_identifier>:<original_purchase_date>`. Den
 * Abschluss (storeFirstSeenAt) rechnet `refreshStore` aus den eigenen Abos.
 */
/** Zeilen-ID der Tabelle `store_subscriptions`: sha1 des Abo-Schluessels, 36 Zeichen. */
export function subscriptionRowId(key) {
  return createHash('sha1').update(key).digest('hex').slice(0, 36);
}

export function parseSubscriber(json, now) {
  const t = new Date(now).getTime();
  const sub = json?.subscriber ?? {};
  const ent = sub.entitlements?.[ENTITLEMENT_ID];
  const subs = sub.subscriptions ?? {};

  const subscriptions = Object.entries(subs)
    .filter(([, s]) => !s.refunded_at && s.original_purchase_date)
    .map(([product, s]) => ({
      key: `${s.store}:${product}:${s.original_purchase_date}`,
      originalPurchaseDate: iso(s.original_purchase_date),
    }));

  if (!ent) {
    return {
      storeActive: false,
      storeUntil: null,
      storeWillRenew: false,
      subscriptions,
    };
  }
  const expires = ent.expires_date ? Date.parse(ent.expires_date) : null;
  const grace = ent.grace_period_expires_date
    ? Date.parse(ent.grace_period_expires_date)
    : null;
  let storeActive;
  let storeUntil;
  if (expires === null) {
    storeActive = true;
    storeUntil = null;
  } else if (expires > t) {
    storeActive = true;
    storeUntil = iso(expires);
  } else if (grace !== null && grace > t) {
    storeActive = true;
    storeUntil = iso(grace);
  } else {
    storeActive = false;
    storeUntil = iso(expires);
  }
  const own = subs[ent.product_identifier];
  const storeWillRenew =
    !!own && !own.unsubscribe_detected_at && !own.refunded_at;
  return { storeActive, storeUntil, storeWillRenew, subscriptions };
}

/**
 * Fragt RevenueCat (REST v1) nach dem Konto. Netz-/Serverfehler oder fehlender
 * Schluessel -> SOURCE_UNAVAILABLE (nie "inaktiv" raten). 404 = unbekannter Kunde.
 */
export async function fetchStore(fetchImpl, key, userId, now) {
  if (!key) throw sourceUnavailable();
  let response;
  try {
    response = await fetchImpl(BASE + encodeURIComponent(userId), {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    });
  } catch (_) {
    throw sourceUnavailable();
  }
  if (response.status === 404) return parseSubscriber({}, now);
  if (!response.ok) throw sourceUnavailable();
  let json;
  try {
    json = await response.json();
  } catch (_) {
    throw sourceUnavailable();
  }
  return parseSubscriber(json, now);
}
