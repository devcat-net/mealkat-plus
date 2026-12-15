/** Fehler mit Antwortcode, wie ihn die App aus `{ok:false, code}` liest. */
export class FnError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export const sourceUnavailable = () => new FnError('SOURCE_UNAVAILABLE', 503);

/**
 * Fuehrt einen Lesezugriff auf RevenueCat/Appwrite aus; jeder Fehler ausser
 * einem FnError wird zu SOURCE_UNAVAILABLE (die App behaelt den letzten Stand).
 */
export async function readable(fn) {
  try {
    return await fn();
  } catch (e) {
    throw e instanceof FnError ? e : sourceUnavailable();
  }
}
