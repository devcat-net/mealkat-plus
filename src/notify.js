import { createHash } from 'node:crypto';
import { TABLES } from './config.js';

// Benachrichtigungen des Haushalts (LK 4.1.6): Zeile in `notifications` (App-Center)
// plus Push. Die Zeilen-ID ist aus (Typ, Team, Empfaenger) abgeleitet, damit ein
// Wiederholungslauf keine zweite Zeile und keinen zweiten Push erzeugt.

const TITLES = {
  household_grace: 'Household',
  household_dissolved: 'Household dissolved',
};

function pushBody(n) {
  if (n.type === 'household_grace') {
    return 'Mealkat Plus no longer covers your household. It ends in 72 hours unless someone subscribes.';
  }
  return n.reason === 'grace_expired'
    ? 'Your household was dissolved because no one covered Mealkat Plus.'
    : 'Your household was dissolved.';
}

/** Zeilen-ID: sha1 aus Typ, Team und Empfaenger, 36 Zeichen (Appwrite-Grenze). */
export function notificationId(type, teamId, userId) {
  return createHash('sha1')
    .update(`${type}:${teamId}:${userId}`)
    .digest('hex')
    .slice(0, 36);
}

const hasPushTarget = (user) =>
  (user?.targets ?? []).some(
    (t) => t.providerType === 'push' && t.expired !== true
  );

/**
 * Legt je Empfaenger eine Zeile an und schickt einen Push, nur wenn die Zeile neu
 * ist, `prefs.pushEnabled` gesetzt ist und ein Push-Ziel existiert. Ein Fehler beim
 * Schreiben wird geworfen (der Aufrufer wiederholt, die IDs sind idempotent); ein
 * Push-Fehler nie. `n`: {type, teamId, recipients, reason?, graceEndsAt?, actorName?}.
 */
export async function notify(deps, n) {
  const payload = JSON.stringify(
    n.type === 'household_grace'
      ? { graceEndsAt: n.graceEndsAt }
      : { reason: n.reason }
  );
  for (const userId of n.recipients) {
    const id = notificationId(n.type, n.teamId, userId);
    const perms = ['read', 'update', 'delete'].map(
      (p) => `${p}("user:${userId}")`
    );
    let fresh = true;
    try {
      await deps.db.create(
        TABLES.notifications,
        id,
        {
          recipientAuthId: userId,
          actorAuthId: '',
          actorName: n.actorName ?? '',
          teamId: n.teamId,
          type: n.type,
          targetType: 'household',
          targetId: n.teamId,
          payload,
          read: false,
          aggregateCount: 1,
        },
        perms
      );
    } catch (e) {
      if (e?.code !== 409) throw e;
      fresh = false;
      // Zweite Frist desselben Haushalts: gleiche ID, neues Fristende -> Text auffrischen, kein Push.
      const old = await deps.db.get(TABLES.notifications, id);
      if (n.type === 'household_grace' && old && old.payload !== payload) {
        await deps.db.update(TABLES.notifications, id, {
          payload,
          read: false,
        });
      }
    }
    if (!fresh) continue;
    try {
      const user = await deps.users.get(userId);
      if (user?.prefs?.pushEnabled === true && hasPushTarget(user)) {
        await deps.push.send({
          users: [userId],
          title: TITLES[n.type],
          body: pushBody(n),
          data: {
            type: n.type,
            targetType: 'household',
            targetId: n.teamId,
            notificationId: id,
          },
        });
      }
    } catch (e) {
      deps.log?.(`PUSH_FAILED ${e?.code ?? ''}`);
    }
  }
}
