import { reconcile } from './reconcile.js';

/**
 * Ereignis `teams.<teamId>.…` (memberships create | update.status | delete, delete):
 * gleicht das Team aus der Wahrheit ab. Ein fehlendes Team ist fuer `reconcile`
 * der Nachzug der Aufloesung — so hilft jede Ereignisfolge, auch wenn die
 * Mitgliedschafts-Ereignisse vor `teams.*.delete` laufen (V-2).
 */
export async function handleEvent(name, deps) {
  const [root, teamId] = String(name ?? '').split('.');
  if (root !== 'teams' || !teamId) return;
  await reconcile(deps, teamId);
}
