import { TABLES } from './config.js';
import { FnError } from './errors.js';
import { upsert } from './rows.js';

// Aufloesen eines Haushalts (LK 4.1.5, Entscheidung 3). Reihenfolge: Grund und
// Mitglieder festhalten -> teams.delete (Punkt ohne Rueckkehr) -> wiederholbarer
// Nachzug. Es werden nie Rezepte oder Zeilen der Mitglieder geloescht (Besitz bleibt).

/** Empfaenger der Nachricht `household_dissolved` je Grund (LK 4.1.6). */
function recipientsOf(row, reason) {
  const members = row.memberIds ?? [];
  return reason === 'grace_expired'
    ? members
    : members.filter((id) => id !== row.ownerId);
}

/**
 * Loest den Haushalt auf. `reason`: 'owner_left' | 'grace_expired'. Gibt
 * {alreadyDissolved} zurueck; Fehler vor `teams.delete` aendern nichts (der
 * festgehaltene Grund wird zurueckgenommen).
 */
export async function dissolveHousehold(
  deps,
  teamId,
  reason,
  actorName = null
) {
  const team = await deps.teams.get(teamId);
  if (!team) {
    await finishDissolution(deps, teamId);
    return { alreadyDissolved: true };
  }
  const confirmed = (await deps.teams.memberships(teamId)).filter(
    (m) => m.confirm === true
  );
  const owner = confirmed.find((m) => m.roles?.includes('owner'));
  await upsert(deps.db, TABLES.households, teamId, {
    ownerId: owner?.userId ?? '',
    memberIds: confirmed.map((m) => m.userId),
    dissolveReason: reason,
    dissolveActorName: reason === 'owner_left' ? actorName : null,
  });
  try {
    await deps.teams.delete(teamId);
  } catch (e) {
    await deps.db
      .update(TABLES.households, teamId, {
        dissolveReason: null,
        dissolveActorName: null,
      })
      .catch(() => {});
    throw e;
  }
  await finishDissolution(deps, teamId);
  return { alreadyDissolved: false };
}

/**
 * Nachzug nach `teams.delete`, beliebig oft wiederholbar: Einladungen loeschen,
 * `lastDissolvedAt` setzen, Nachricht schreiben, zuletzt die `households`-Zeile
 * loeschen. Fehlt `dissolveReason`, hat `mealkat-account-delete` das Team geloescht
 * (`owner_deleted`: der Eigentuemer bekommt weder Nachricht noch `lastDissolvedAt`).
 */
export async function finishDissolution(deps, teamId) {
  const row = await deps.db.get(TABLES.households, teamId);
  if (!row) return;
  const reason = row.dissolveReason ?? 'owner_deleted';
  const members = row.memberIds ?? [];

  for (const inv of await deps.db.list(TABLES.invitations, {
    eq: { senderTeamId: teamId },
  })) {
    await deps.db.remove(TABLES.invitations, inv.$id);
  }
  const nowIso = deps.now().toISOString();
  for (const userId of members) {
    if (reason === 'owner_deleted' && userId === row.ownerId) continue;
    await upsert(deps.db, TABLES.entitlements, userId, {
      lastDissolvedAt: nowIso,
    });
  }
  await deps.notify({
    type: 'household_dissolved',
    teamId,
    recipients: recipientsOf(row, reason),
    reason,
    ...(row.dissolveActorName ? { actorName: row.dissolveActorName } : {}),
  });
  await deps.db.remove(TABLES.households, teamId);
}

/** HTTP-Aktion `dissolve {teamId}`: nur der Eigentuemer (LK 4.1.5). */
export async function dissolveAction(deps, userId, body) {
  const teamId = body?.teamId;
  if (typeof teamId !== 'string' || !teamId.trim()) {
    throw new FnError('BAD_REQUEST', 400);
  }
  const team = await deps.teams.get(teamId);
  if (!team) {
    const row = await deps.db.get(TABLES.households, teamId);
    if (row && row.ownerId !== userId) throw new FnError('NOT_OWNER', 403);
    return dissolveHousehold(deps, teamId, 'owner_left');
  }
  const owner = (await deps.teams.memberships(teamId)).find(
    (m) => m.confirm === true && m.roles?.includes('owner')
  );
  if (owner?.userId !== userId) throw new FnError('NOT_OWNER', 403);
  return dissolveHousehold(deps, teamId, 'owner_left', owner.userName ?? null);
}
