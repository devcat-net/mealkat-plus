import { dissolveHousehold, finishDissolution } from './dissolve.js';
import { handleEvent } from './events.js';
import { notify } from './notify.js';
import { runSchedule } from './schedule.js';

/** Haengt die abgeleiteten Operationen an die SDK-Fassade (`reconcile` ruft sie ueber `deps`). */
export function wire(deps) {
  deps.dissolve = (teamId, reason, actorName) =>
    dissolveHousehold(deps, teamId, reason, actorName);
  deps.finishDissolution = (teamId) => finishDissolution(deps, teamId);
  deps.notify = (n) => notify(deps, n);
  deps.jobs = { event: handleEvent, schedule: runSchedule };
  return deps;
}
