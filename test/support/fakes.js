/**
 * In-memory Doppelgaenger der SDK-Fassade (`deps`, siehe src/sdk.js): Tabellen,
 * Konten, Teams, RevenueCat-`fetch`, Uhr. Kein Netz, keine node-appwrite.
 */
export function makeWorld({ now = '2026-12-15T12:00:00.000Z' } = {}) {
  const w = {
    clock: new Date(now),
    tables: {},
    users: {},
    teams: {},
    memberships: {},
    rc: {},
    rcCalls: [],
    notified: [],
    dissolved: [],
    finished: [],
    removedMemberships: [],
    pushed: [],
    permissions: {},
  };
  const table = (t) => (w.tables[t] ??= new Map());
  const err = (code) => Object.assign(new Error(`e${code}`), { code });

  const db = {
    get: async (t, id) => (table(t).get(id) ? { ...table(t).get(id) } : null),
    create: async (t, id, data, permissions) => {
      if (table(t).has(id)) throw err(409);
      table(t).set(id, { $id: id, ...data });
      if (permissions) w.permissions[`${t}/${id}`] = permissions;
    },
    update: async (t, id, data) => {
      if (!table(t).has(id)) throw err(404);
      table(t).set(id, { ...table(t).get(id), ...data });
    },
    remove: async (t, id) => {
      table(t).delete(id);
    },
    list: async (t, { eq = {}, lt = {}, limit } = {}) =>
      [...table(t).values()]
        .filter((r) => Object.entries(eq).every(([k, v]) => r[k] === v))
        .filter((r) =>
          Object.entries(lt).every(([k, v]) => r[k] != null && r[k] < v)
        )
        .slice(0, limit)
        .map((r) => ({ ...r })),
  };

  const deps = {
    db,
    users: {
      get: async (id) => {
        if (!w.users[id]) throw err(404);
        return w.users[id];
      },
    },
    teams: {
      get: async (id) => (w.teams[id] ? { ...w.teams[id] } : null),
      list: async () =>
        Object.keys(w.teams).map((id) => ({
          $id: id,
          total: (w.memberships[id] ?? []).filter((m) => m.confirm).length,
        })),
      memberships: async (id) =>
        (w.memberships[id] ?? []).map((m) => ({ ...m })),
      userMemberships: async (userId) =>
        Object.entries(w.memberships).flatMap(([teamId, ms]) =>
          ms.filter((m) => m.userId === userId).map((m) => ({ ...m, teamId }))
        ),
      deleteMembership: async (teamId, membershipId) => {
        w.removedMemberships.push([teamId, membershipId]);
        w.memberships[teamId] = w.memberships[teamId].filter(
          (m) => m.$id !== membershipId
        );
      },
      delete: async (id) => {
        delete w.teams[id];
        delete w.memberships[id];
      },
    },
    fetch: async (url) => {
      w.rcCalls.push(url);
      const userId = decodeURIComponent(url.split('/').pop());
      const r = w.rc[userId];
      if (r instanceof Error) throw r;
      if (r === undefined) return { ok: false, status: 404 };
      if (typeof r === 'number') return { ok: false, status: r };
      return { ok: true, status: 200, json: async () => r };
    },
    push: {
      send: async (m) => {
        w.pushed.push(m);
      },
    },
    now: () => new Date(w.clock),
    revenueCatKey: 'sk_test',
    log: () => {},
    notify: async (n) => {
      w.notified.push(n);
    },
    dissolve: async (teamId, reason) => {
      w.dissolved.push([teamId, reason]);
    },
    finishDissolution: async (teamId) => {
      w.finished.push(teamId);
    },
  };

  w.deps = deps;
  w.addUser = (
    id,
    { createdAt = '2026-12-10T00:00:00.000Z', labels = [], name = id } = {}
  ) => {
    w.users[id] = { $id: id, $createdAt: createdAt, labels, name };
  };
  w.addTeam = (teamId, members, { pending = [] } = {}) => {
    w.teams[teamId] = { $id: teamId };
    w.memberships[teamId] = [
      ...members.map(([userId, role = 'member'], i) => ({
        $id: `m_${teamId}_${userId}`,
        userId,
        roles: [role],
        confirm: true,
        userName: userId,
      })),
      ...pending.map((userId) => ({
        $id: `m_${teamId}_${userId}`,
        userId,
        roles: ['member'],
        confirm: false,
      })),
    ];
  };
  return w;
}

/** Antwort von GET /v1/subscribers/<id> (Form wie im Messprotokoll V-3). */
export function subscriber({
  expires = null,
  grace = null,
  product = 'mealkat_plus_monthly',
  original = '2026-10-20T10:00:00Z',
  unsubscribed = null,
  refunded = null,
  entitled = true,
} = {}) {
  return {
    subscriber: {
      entitlements: entitled
        ? {
            premium: {
              expires_date: expires,
              grace_period_expires_date: grace,
              product_identifier: product,
              purchase_date: original,
            },
          }
        : {},
      subscriptions: {
        [product]: {
          expires_date: expires,
          grace_period_expires_date: grace,
          original_purchase_date: original,
          unsubscribe_detected_at: unsubscribed,
          refunded_at: refunded,
          store: 'app_store',
        },
      },
    },
  };
}

export const advance = (w, ms) => {
  w.clock = new Date(w.clock.getTime() + ms);
};
