import { FnError } from './errors.js';
import { actions } from './actions.js';

// ---------------------------------------------------------------------------
// mealkat-plus — Appwrite Function (Node, ESM). LK-SUB-04-06-08 4.1.5.
//
// Weiche nach `x-appwrite-trigger` (V-1: http | schedule | event):
//   http     — Aktionen (sync, inviteStatus, dissolve). Identitaet NUR aus dem
//              vom Server gesetzten `x-appwrite-user-id`, nie aus Body/Key.
//   event    — nur Abgleich (reconcile / Nachzug), aus der Wahrheit gerechnet.
//   schedule — nur Abgleiche (Frist-Ende, Zahler-Pruefung, Rueckfall-Durchlauf).
// Ein vorgetaeuschter Ausloeser kann daher nichts aendern, was nicht ohnehin
// gilt. Antwort: {ok:true, ...} oder {ok:false, code}.
//
// ENV: DATABASE_ID, REVENUECAT_SECRET_KEY (Secret), APPWRITE_FUNCTION_* (Laufzeit).
// ---------------------------------------------------------------------------

const fail = (code, status) => ({ status, body: { ok: false, code } });

/**
 * Reine Weiche (testbar ohne Netz): {trigger, headers, body} + deps -> {status, body}.
 */
export async function handle({ trigger, headers = {}, body = {} }, deps) {
  try {
    switch (trigger) {
      case 'http': {
        const userId = headers['x-appwrite-user-id']?.trim();
        if (!userId) return fail('UNAUTHENTICATED', 401);
        // Nur eigene Schluessel: `constructor`/`toString` etc. duerfen nie aufloesen.
        const name = body?.action;
        if (typeof name !== 'string' || !Object.hasOwn(actions, name)) {
          return fail('BAD_REQUEST', 400);
        }
        const run = actions[name];
        const result = await run(deps, userId, body);
        return { status: 200, body: { ok: true, ...result } };
      }
      case 'event':
        await deps.jobs?.event?.(headers['x-appwrite-event'], deps);
        return { status: 200, body: { ok: true } };
      case 'schedule':
        await deps.jobs?.schedule?.(deps);
        return { status: 200, body: { ok: true } };
      default:
        return fail('BAD_REQUEST', 400);
    }
  } catch (e) {
    if (e instanceof FnError) return fail(e.code, e.status);
    // Nur Code und Typ ins Log, nie die Meldung (kann Zeilen-IDs tragen).
    deps.log?.(`SERVER_ERROR ${[e?.code, e?.type].filter(Boolean).join(':')}`);
    return fail('SERVER_ERROR', 500);
  }
}

/**
 * Body als JSON; ein leerer Body (Zeitplan-Lauf) gilt als {}. Liest nur `bodyText`:
 * der Getter `bodyJson` wirft bei leerem Body. Wirft bei kaputtem JSON.
 */
export function readBody(req) {
  const text = typeof req.bodyText === 'string' ? req.bodyText : '';
  return text.trim() ? JSON.parse(text) : {};
}

export default async ({ req, res, error }) => {
  let body;
  try {
    body = readBody(req);
  } catch (_) {
    return res.json({ ok: false, code: 'BAD_REQUEST' }, 400);
  }
  const { createDeps } = await import('./sdk.js');
  const deps = createDeps(req.headers['x-appwrite-key'] ?? '', error);
  const out = await handle(
    { trigger: req.headers['x-appwrite-trigger'], headers: req.headers, body },
    deps
  );
  return res.json(out.body, out.status);
};
