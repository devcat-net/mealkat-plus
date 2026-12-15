/** Zeile anlegen oder ueberschreiben; 409 beim Anlegen (gleichzeitig angelegt) -> aktualisieren. */
export async function upsert(db, table, id, data) {
  if (await db.get(table, id)) return db.update(table, id, data);
  try {
    return await db.create(table, id, data);
  } catch (e) {
    if (e?.code === 409) return db.update(table, id, data);
    throw e;
  }
}
