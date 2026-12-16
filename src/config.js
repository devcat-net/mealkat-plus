// Tabellen-IDs wie im Messprotokoll (RP-SUB-04-06-08 Schritt 1) und Konstanten
// der Stufen-Regel (LK 4.1.3 / 4.1.4). Die Datenbank kommt aus DATABASE_ID.

export const TABLES = {
  entitlements: 'entitlements',
  households: 'households',
  aiUsage: 'ai_usage',
  invitations: 'invitations',
  notifications: 'notifications',
  storeSubscriptions: 'store_subscriptions',
};

/** Konto-Label, das Plus ohne Abo freischaltet (MEAL-99). */
export const PLUS_LABEL = 'mealkatplus';
/** Entitlement-ID der App bei RevenueCat (subscription_repository_impl.dart). */
export const ENTITLEMENT_ID = 'premium';

export const TRIAL_DAYS = 14;
export const TRIAL_IMPORT_LIMIT = 10;
export const POT_MONTHLY_LIMIT = 150;
export const GRACE_HOURS = 72;
/** Wiederholungsfenster, wenn die Aufloesung nach Fristende scheitert (UC-SUB-06 FF-3). */
export const GRACE_RETRY_MS = 15 * 60 * 1000;
/** Drossel: RevenueCat hoechstens stuendlich je Konto (ausser `sync`). */
export const STORE_TTL_MS = 60 * 60 * 1000;

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
