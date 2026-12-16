import { trialEnd } from './access.js';
import { TABLES } from './config.js';
import { dissolveAction } from './dissolve.js';
import { refreshStore } from './account.js';
import { FnError, readable } from './errors.js';
import { readPot, readTrialUsed } from './pot.js';
import { reconcile } from './reconcile.js';

/**
 * Aktiver Haushalt der Person (LK 4.1.4): bestaetigte Mitgliedschaft; bei zweien
 * die beigetretene (nicht eigene), wie `team_repository.dart` `_joinedOrOwned`.
 */
function activeTeamId(memberships) {
  const mine = memberships.filter((m) => m.confirm === true);
  const joined = mine.find((m) => !m.roles?.includes('owner'));
  return (joined ?? mine[0])?.teamId ?? null;
}

const toHousehold = (view, userId) => ({
  teamId: view.teamId,
  isOwner: view.ownerId === userId,
  memberCount: view.memberCount,
  pendingCount: view.pendingCount,
  coveredBy: view.coveredBy,
  coverSource: view.coverSource,
  coveredByName: view.coveredByName,
  coverEndsAt: view.coverEndsAt,
  graceEndsAt: view.graceEndsAt,
  potMonth: view.potMonth,
  potUsed: view.potUsed,
  otherPayers: view.otherPayers,
});

/**
 * `sync`: Store pruefen (immer, die Drossel gilt nur fuer den Zeitplan), Haushalt
 * abgleichen, AccessSnapshot liefern (LK 4.1.5). Hat der Aufrufer ein Abo von
 * einem anderen Konto uebernommen, werden zuerst dessen Haushalte abgeglichen
 * (Fehler dort brechen nichts ab, Log TAKEOVER_FAILED). Das Vorgaenger-Team gleicht der
 * Ereignis-Pfad (`teams.*.memberships.*.delete`) ab; aus dem Body wird nichts
 * Team-bezogenes uebernommen.
 */
async function sync(deps, userId) {
  // Reihenfolge ist Vertrag (LK 4.1.2): 1 Store des Aufrufers (schreibt Abo-Zeile
  // und Halter zuerst), 2 Haushalte der Vorbesitzer, 3 eigener Haushalt.
  const account = await refreshStore(deps, userId, { force: true });
  for (const holder of account.previousHolders) {
    try {
      const theirs = await deps.teams.userMemberships(holder);
      for (const m of theirs.filter((x) => x.confirm === true)) {
        await reconcile(deps, m.teamId);
      }
    } catch (e) {
      deps.log?.(`TAKEOVER_FAILED ${e?.code ?? ''}`);
    }
  }
  const memberships = await readable(() => deps.teams.userMemberships(userId));
  const teamId = activeTeamId(memberships);
  const view = teamId ? await reconcile(deps, teamId) : null;
  const trialImportsUsed = await readable(() => readTrialUsed(deps.db, userId));
  const household =
    view && !view.gone && !view.dissolved ? toHousehold(view, userId) : null;
  // Own Plus without a household counts in `pot_<userId>` (recipe-creator);
  // only sent when that row exists, so the household shape stays unchanged.
  const personalPot = household
    ? null
    : await readable(() => readPot(deps.db, userId));
  return {
    serverNow: deps.now().toISOString(),
    account: {
      trialEndsAt: account.trialEndsAt,
      store: account.store,
      label: account.label,
      trialImportsUsed,
      lastDissolvedAt: account.lastDissolvedAt,
      storeFirstSeenAt: account.storeFirstSeenAt,
      ...(personalPot && { personalPot }),
    },
    household,
  };
}

/**
 * `inviteStatus`: nur mit Mitgliedschaft (offen oder bestaetigt) oder offener
 * Einladungszeile fuer die Person, sonst NOT_INVITED 403. Zustand aus der
 * `households`-Zeile: gedeckt -> covered, laufende Frist -> grace, sonst gone;
 * fehlendes Team -> gone (der Haushalt ist aufgeloest).
 */
async function inviteStatus(deps, userId, body) {
  const teamId = body?.teamId;
  if (typeof teamId !== 'string' || !teamId.trim()) {
    throw new FnError('BAD_REQUEST', 400);
  }
  const now = deps.now().getTime();
  const team = await readable(() => deps.teams.get(teamId));
  const memberships = team
    ? await readable(() => deps.teams.memberships(teamId))
    : [];
  const invited =
    (
      await readable(() =>
        deps.db.list(TABLES.invitations, {
          eq: {
            senderTeamId: teamId,
            recipientAuthId: userId,
            status: 'pending',
          },
        })
      )
    ).length > 0;
  if (!memberships.some((m) => m.userId === userId) && !invited) {
    throw new FnError('NOT_INVITED', 403);
  }
  if (!team) return { state: 'gone' };
  const row = await readable(() => deps.db.get(TABLES.households, teamId));
  if (row?.coveredBy) return { state: 'covered' };
  if (row?.graceEndsAt && Date.parse(row.graceEndsAt) > now) {
    return { state: 'grace', graceEndsAt: row.graceEndsAt };
  }
  return { state: 'gone' };
}

/** HTTP-Aktionen (LK 4.1.5): `(deps, userId, body) -> Antwort ohne ok`. */
export const actions = { sync, inviteStatus, dissolve: dissolveAction };
