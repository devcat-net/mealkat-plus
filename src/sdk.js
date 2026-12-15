import {
  Client,
  ID,
  Messaging,
  Query,
  TablesDB,
  Teams,
  Users,
} from 'node-appwrite';
import { wire } from './wire.js';

const PAGE = 100;
const notFound = (e) => e?.code === 404;

/** Alle Zeilen einer Listenabfrage, seitenweise (Cursor), bis `max` (optional). */
async function listAll(fetchPage, max = Infinity) {
  const out = [];
  let cursor;
  for (;;) {
    const queries = [Query.limit(PAGE)];
    if (cursor) queries.push(Query.cursorAfter(cursor));
    const page = await fetchPage(queries);
    out.push(...page);
    if (page.length < PAGE || out.length >= max) break;
    cursor = page[page.length - 1].$id;
  }
  return out.slice(0, max);
}

/**
 * Die dünne SDK-Fassade, gegen die alle Module laufen (`deps`). Tests ersetzen
 * sie durch in-memory Doppelgänger (test/support/fakes.js); dies hier ist der
 * einzige Ort mit node-appwrite-Aufrufen. Liest den Schlüssel aus dem
 * Ausführungs-Header `x-appwrite-key`.
 */
export function createDeps(apiKey, log) {
  const client = new Client()
    .setEndpoint(process.env.APPWRITE_FUNCTION_API_ENDPOINT)
    .setProject(process.env.APPWRITE_FUNCTION_PROJECT_ID)
    .setKey(apiKey);
  const tables = new TablesDB(client);
  const teams = new Teams(client);
  const users = new Users(client);
  const databaseId = process.env.DATABASE_ID;
  const messaging = new Messaging(client);
  const tid = (t) =>
    ({
      invitations: process.env.INVITATION_TABLE_ID,
      notifications: process.env.NOTIFICATIONS_COLLECTION_ID,
    })[t] ?? t;

  const membership = (m) => ({
    $id: m.$id,
    userId: m.userId,
    userName: m.userName,
    roles: m.roles,
    confirm: m.confirm,
    teamId: m.teamId,
  });

  return wire({
    log,
    fetch: (url, options) => fetch(url, options),
    now: () => new Date(),
    revenueCatKey: process.env.REVENUECAT_SECRET_KEY ?? '',
    db: {
      get: async (t, id) => {
        try {
          return await tables.getRow({
            databaseId,
            tableId: tid(t),
            rowId: id,
          });
        } catch (e) {
          if (notFound(e)) return null;
          throw e;
        }
      },
      create: (t, id, data, permissions) =>
        tables.createRow({
          databaseId,
          tableId: tid(t),
          rowId: id,
          data,
          permissions,
        }),
      update: (t, id, data) =>
        tables.updateRow({ databaseId, tableId: tid(t), rowId: id, data }),
      remove: async (t, id) => {
        try {
          await tables.deleteRow({ databaseId, tableId: tid(t), rowId: id });
        } catch (e) {
          if (!notFound(e)) throw e;
        }
      },
      list: (t, { eq = {}, lt = {}, limit } = {}) =>
        listAll(
          async (paging) =>
            (
              await tables.listRows({
                databaseId,
                tableId: tid(t),
                queries: [
                  ...Object.entries(eq).map(([k, v]) => Query.equal(k, v)),
                  ...Object.entries(lt).map(([k, v]) => Query.lessThan(k, v)),
                  ...paging,
                ],
              })
            ).rows,
          limit
        ),
    },
    users: {
      get: async (userId) => users.get({ userId }),
    },
    push: {
      send: ({ users: to, title, body, data }) =>
        messaging.createPush({
          messageId: ID.unique(),
          title,
          body,
          users: to,
          data,
        }),
    },
    teams: {
      get: async (teamId) => {
        try {
          return await teams.get({ teamId });
        } catch (e) {
          if (notFound(e)) return null;
          throw e;
        }
      },
      list: async () =>
        (
          await listAll(
            async (queries) => (await teams.list({ queries })).teams
          )
        ).map((t) => ({ $id: t.$id, total: t.total })),
      memberships: async (teamId) =>
        (
          await listAll(
            async (queries) =>
              (await teams.listMemberships({ teamId, queries })).memberships
          )
        ).map(membership),
      userMemberships: async (userId) =>
        (
          await listAll(
            async (queries) =>
              (await users.listMemberships({ userId, queries })).memberships
          )
        ).map(membership),
      deleteMembership: async (teamId, membershipId) => {
        try {
          await teams.deleteMembership({ teamId, membershipId });
        } catch (e) {
          if (!notFound(e)) throw e;
        }
      },
      delete: async (teamId) => {
        try {
          await teams.delete({ teamId });
        } catch (e) {
          if (!notFound(e)) throw e;
        }
      },
    },
  });
}
