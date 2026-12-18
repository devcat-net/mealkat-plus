# mealkat-plus

Appwrite Function (Node, ESM, `src/main.js`) für Mealkat Plus: Anspruch je Konto
und Haushalt, Frist, Auflösen, Benachrichtigungen (LK-SUB-04-06-08 4.1,
RP-SUB-04-06-08 Etappe 7/8 im `mealkat-mobile`-Repo). Function-ID `mealkat-plus`,
Repo `devcat-net/mealkat-plus`, VCS-Deploy von `main`.

## Einstellungen

- Execute: `users`; Timeout **300 s** (der Zeitplan-Lauf braucht ihn)
- Scopes: `users.read`, `teams.read`, `teams.write`, `rows.read`, `rows.write`, `messages.write`
- Variablen: `DATABASE_ID`; `REVENUECAT_SECRET_KEY` als **Secret** (der Wert steht
  nirgends im Repo); `NOTIFICATIONS_COLLECTION_ID` (Tabelle `notifications`, wie in
  `mealkat-notify-fanout`, Wert aus `appwrite_constants.dart` der App);
  `INVITATION_TABLE_ID` optional (Standard `invitations`)
- Auslöser: HTTP; Ereignisse `teams.*.memberships.*.create`,
  `teams.*.memberships.*.update.status`, `teams.*.memberships.*.delete`, `teams.*.delete`.
  Zeitplan `*/15 * * * *`, gesetzt am 2026-12-18 (vor dem App-Release, auf Wunsch
  des Users; geprüft: kein Team ohne Deckung mit mehr als einer Person).

## Weiche

`x-appwrite-trigger` (`http` | `event` | `schedule`). Nur `http` führt Aktionen aus;
die Identität kommt ausschließlich aus `x-appwrite-user-id`. Ereignis und Zeitplan
führen nur Abgleiche aus der Wahrheit aus.

## Aktionen (HTTP, Body `{action, …}`)

| Aktion                  | Wirkung                                   | Antwort `ok:true`                                             |
| ----------------------- | ----------------------------------------- | ------------------------------------------------------------- |
| `sync`                  | Store prüfen, Haushalt abgleichen         | `AccessSnapshot` (Form: `test/fixtures/access-snapshot.json`) |
| `inviteStatus {teamId}` | Zustand einer Einladung                   | `{state:'covered'\|'grace'\|'gone', graceEndsAt?}`            |
| `dissolve {teamId}`     | Auflösen mit `owner_left`, nur Eigentümer | `{alreadyDissolved}`                                          |

Antwort sonst `{ok:false, code}`. Codes: `UNAUTHENTICATED` 401, `BAD_REQUEST` 400,
`SOURCE_UNAVAILABLE` 503, `NOT_INVITED` 403, `NOT_OWNER` 403, `SERVER_ERROR` 500
(bei `dissolve` vor `teams.delete`: nichts geändert).

## Zahler-Wechsel und Fristende (RP-SUB-02-05)

Jeder RevenueCat-Abruf (`sync`, `reconcile`, Zeitplan) pflegt je Abo eine Zeile in
`store_subscriptions`: `purchaserId` (Konto des Abschlusses) und `holderId` (Konto, bei dem
RevenueCat das Abo zuletzt gemeldet hat). Wechselt der Halter, wird das alte Konto
Vorbesitzer und sofort frisch gelesen (eine Ebene, kein weiterer Vorbesitzer). In `sync`
gilt die feste Reihenfolge: Store des Aufrufers, Haushalte der Vorbesitzer (Fehler nur Log
`TAKEOVER_FAILED`), eigener Haushalt. `entitlements.storeFirstSeenAt` zählt nur eigene
Abschlüsse (`purchaserId` = Konto) und wird einmal gesetzt; ein übernommenes Abo beendet die
Testzeit nie. Im Fristende-Zweig von `reconcile` (`households.graceEndsAt` ≤ jetzt) wird jedes
bestätigte Mitglied ohne Stunden-Drossel bei RevenueCat gefragt (höchstens 6 Abrufe).
**Die Tabelle `store_subscriptions` muss vor dem Deploy existieren** (Spalten `purchaserId`,
`holderId` je string 36, Pflicht; Zeilen-ID = sha1 des Schlüssels
`<store>:<product_identifier>:<original_purchase_date>`, 36 Zeichen; Permissions `[]`),
sonst scheitert jeder `sync` mit `SOURCE_UNAVAILABLE`.

## Auflösen

Grund und Mitglieder in `households` festhalten → `teams.delete` → wiederholbarer
Nachzug (Einladungen löschen, `entitlements.lastDissolvedAt`, Nachricht, Zeile
löschen). Ein Fehler lässt die Zeile stehen; Ereignis und Zeitplan wiederholen.
Fehlt `dissolveReason`, gilt `owner_deleted` (Kontolöschung, keine Nachricht an den
Eigentümer). Rezepte und Zeilen der Mitglieder werden nie angefasst.

## Ereignisse

Jedes `teams.<id>.…` gleicht das Team ab; ein fehlendes Team ist der Nachzug der
Auflösung, so hilft jede Reihenfolge der Ereignisse.

## Zeitplan (alle 15 Minuten)

1. Frist-Ende: `households` mit `graceEndsAt` < jetzt, alle. Der Text nennt die Uhrzeit,
   das Auflösen folgt bis zu 15 Minuten später.
2. Zahler: `entitlements` mit `storeActive` und `storeCheckedAt` älter als 1 h, höchstens
   50 je Lauf; Abgleich der Teams nur bei geändertem Anspruch.
3. Erster Lauf jeder Stunde: Rückfall-Durchlauf über alle `households`-Zeilen und alle
   Teams mit mehr als einer Person ohne Zeile (Rollout).

## Tabellen

`entitlements`, `households`, `ai_usage`, `store_subscriptions` (nur Server, ohne Rechte); schreibt zusätzlich
`notifications` (Typ `household_grace`/`household_dissolved`, `targetType: household`,
Zeilen-ID = sha1(Typ, Team, Empfänger) auf 36 Zeichen; Push nur bei neuer Zeile,
`prefs.pushEnabled` und Push-Ziel) und liest `invitations`. Die Enum-Werte der
Spalten müssen vorher erweitert sein (RP Schritt 36), sonst schlägt das Schreiben fehl.

## Tests

`npm test` (`node --test`), ohne Netz: SDK und `fetch` sind injizierte Doppelgänger
(`test/support/fakes.js`). `test/fixtures/stufen-faelle.json` ist die byte-gleiche Kopie
der App-Falltabelle (`test/fixtures/access_level_cases.json` im `mealkat-mobile`-Repo);
nicht umformatieren (`.prettierignore`). Die Snapshot-Form teilt sich mit der App
`test/fixtures/access-snapshot.json`. Format: `npx prettier --check .`.
