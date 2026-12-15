# mealkat-plus

Appwrite Function (Node, ESM, `src/main.js`) für Mealkat Plus: Anspruch je Konto
und Haushalt, Frist, Auflösen, Benachrichtigungen (LK-SUB-04-06-08 4.1,
RP-SUB-04-06-08 Etappe 7/8 im `mealkat-mobile`-Repo). Function-ID `mealkat-plus`,
Repo `devcat-net/mealkat-plus`, VCS-Deploy von `main`.

## Einstellungen

- Execute: `users`
- Scopes: `users.read`, `teams.read`, `teams.write`, `rows.read`, `rows.write`, `messages.write`
- Variablen: `DATABASE_ID`; `REVENUECAT_SECRET_KEY` als **Secret** (der Wert steht
  nirgends im Repo); `INVITATION_TABLE_ID` optional (Standard `invitations`)
- Auslöser: HTTP; Ereignisse `teams.*.memberships.*.create`,
  `teams.*.memberships.*.update.status`, `teams.*.memberships.*.delete`, `teams.*.delete`;
  Zeitplan `*/15 * * * *` (erst nach dem App-Release aktivieren)

## Weiche

`x-appwrite-trigger` (`http` | `event` | `schedule`). Nur `http` führt Aktionen aus;
die Identität kommt ausschließlich aus `x-appwrite-user-id`. Ereignis und Zeitplan
führen nur Abgleiche aus der Wahrheit aus.

Antwort: `{ok:true, …}` oder `{ok:false, code}`. Codes: `UNAUTHENTICATED` 401,
`BAD_REQUEST` 400, `SOURCE_UNAVAILABLE` 503, `NOT_INVITED` 403, `NOT_OWNER` 403,
`SERVER_ERROR` 500.

## Tests

`npm test` (`node --test`), ohne Netz: SDK und `fetch` sind injizierte Doppelgänger.
`test/fixtures/stufen-faelle.json` ist die byte-gleiche Kopie der App-Falltabelle
(`test/fixtures/access_level_cases.json` im `mealkat-mobile`-Repo).
