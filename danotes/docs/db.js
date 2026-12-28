// Acceso a IndexedDB. Cada función exportada usa una sola transacción.
import {
  DEFAULT_CATEGORY, DEFAULT_CATEGORY_ID, normalizeNote, planBackupImport, planCsvImport, planTagChange, stampOf,
} from "./logic.js";

const DB_NAME = "danotes-2";
let connection = null;

export class ConflictError extends Error {
  constructor(current) {
    super("La nota cambió en otra pestaña.");
    this.current = current; // null si se eliminó
  }
}

const wait = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

export function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      const categories = db.createObjectStore("categories", { keyPath: "id" });
      categories.createIndex("name", "name", { unique: true });
      categories.add({ id: DEFAULT_CATEGORY_ID, name: DEFAULT_CATEGORY });
      db.createObjectStore("notes", { keyPath: "id" });
      db.createObjectStore("meta");
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      connection = request.result;
      // Permite que una versión futura actualice la base desde otra pestaña.
      connection.onversionchange = () => { connection.close(); connection = null; };
      connection.onclose = () => { connection = null; };
      resolve();
    };
  });
}

async function transaction(mode, work) {
  if (!connection) await openDatabase();
  return new Promise((resolve, reject) => {
    // «strict» confirma cuando los datos ya están en el disco, no solo en memoria.
    const tx = connection.transaction(["categories", "notes", "meta"], mode, { durability: "strict" });
    const stores = {
      categories: tx.objectStore("categories"),
      notes: tx.objectStore("notes"),
      meta: tx.objectStore("meta"),
    };
    let result, failure;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure ?? tx.error ?? new Error("Operación cancelada."));
    work(stores).then((value) => { result = value; }, (error) => {
      failure = error;
      try { tx.abort(); } catch { /* Ya estaba cancelada. */ }
    });
  });
}

const read = (work) => transaction("readonly", work);

/** Siempre avanza, aunque se guarde dos veces en el mismo milisegundo. */
const nextStamp = (note) => new Date(Math.max(Date.now(), note ? Date.parse(stampOf(note)) + 1 : 0)).toISOString();

const write = (work) => transaction("readwrite", async (stores) => {
  const result = await work(stores);
  const now = new Date().toISOString();
  if (!(await wait(stores.meta.get("firstChangeAt")))) stores.meta.put(now, "firstChangeAt");
  stores.meta.put(now, "lastChangeAt");
  return result;
});

export const loadAll = () => read(async ({ categories, notes, meta }) => {
  // `replaced` puede ser muy grande y solo hace falta al recuperarlo.
  const keys = (await wait(meta.getAllKeys())).filter((key) => key !== "replaced");
  const [categoryList, noteList, ...values] = await Promise.all([
    wait(categories.getAll()), wait(notes.getAll()), ...keys.map((key) => wait(meta.get(key))),
  ]);
  return {
    categories: categoryList, notes: noteList.map(normalizeNote),
    meta: Object.fromEntries(keys.map((key, i) => [key, values[i]])),
  };
});

/**
 * Guarda una nota si nadie la cambió desde `expected` (su `updatedAt` conocido, o null
 * si todavía no existe). Si cambió, o si está en la papelera, lanza ConflictError y no
 * escribe nada. `revive` la saca de la papelera al guardar.
 */
export const saveNote = (data, expected, revive = false) => write(async ({ categories, notes }) => {
  const current = (await wait(notes.get(data.id))) ?? null;
  if ((current?.updatedAt ?? null) !== expected || (current?.deletedAt && !revive)) throw new ConflictError(current);
  const categoryExists = await wait(categories.getKey(data.categoryId));
  const changedAt = nextStamp(current);
  const note = {
    ...normalizeNote(current ?? {}), id: data.id, title: data.title, content: data.content,
    categoryId: categoryExists ? data.categoryId : DEFAULT_CATEGORY_ID,
    isFavorite: data.isFavorite, isPinned: data.isPinned, tags: data.tags,
    createdAt: current?.createdAt ?? changedAt, updatedAt: changedAt, changedAt,
    ...(revive && { deletedAt: null }),
  };
  // Marcar como favorita o fijar no cuenta como modificar la nota.
  const written = (n) => JSON.stringify([n.title, n.content, n.categoryId, n.tags]);
  if (current && written(normalizeNote(current)) === written(note)) note.updatedAt = current.updatedAt;
  await wait(notes.put(note));
  return note;
});

/** Cambia el estado de una nota (archivada, papelera) sin tocar su contenido ni su fecha de modificación. */
export const updateNote = (id, changes) => write(async ({ notes }) => {
  const current = await wait(notes.get(id));
  if (!current) throw new Error("La nota ya no existe.");
  await wait(notes.put({ ...normalizeNote(current), ...changes, changedAt: nextStamp(current) }));
});

/** Eliminación definitiva: solo de notas que ya están en la papelera. */
export const purgeNotes = (ids = null) => write(async ({ notes }) => {
  let count = 0;
  for (const note of await wait(notes.getAll())) {
    if (note.deletedAt && (!ids || ids.includes(note.id))) { notes.delete(note.id); count++; }
  }
  return count;
});

/** Renombra una etiqueta en todas las notas, o la quita si `name` es null. */
export const changeTag = (key, name) => write(async ({ notes }) => {
  for (const note of planTagChange(await wait(notes.getAll()), key, name)) {
    notes.put({ ...normalizeNote(note), changedAt: nextStamp(note) });
  }
});

export const createCategory = (name) => write(async ({ categories }) => {
  const category = { id: crypto.randomUUID(), name };
  await wait(categories.add(category));
  return category;
});

export const renameCategory = (id, name) => write(async ({ categories }) => {
  if (id === DEFAULT_CATEGORY_ID) throw new Error("La categoría predeterminada no se puede renombrar.");
  if (!(await wait(categories.get(id)))) throw new Error("La categoría ya no existe.");
  await wait(categories.put({ id, name }));
});

export const deleteCategory = (id) => write(async ({ categories, notes }) => {
  if (id === DEFAULT_CATEGORY_ID) throw new Error("La categoría predeterminada no puede eliminarse.");
  for (const note of await wait(notes.getAll())) {
    if (note.categoryId === id) notes.put({ ...normalizeNote(note), categoryId: DEFAULT_CATEGORY_ID, changedAt: nextStamp(note) });
  }
  await wait(categories.delete(id));
});

async function applyPlan(plan, { categories, notes }) {
  for (const category of plan.categories) categories.add(category);
  for (const note of plan.notes) notes.put(note);
}

export const importCsv = (text) => write(async (stores) => {
  const plan = planCsvImport(
    text, await wait(stores.categories.getAll()), await wait(stores.notes.getAll()),
    { newId: () => crypto.randomUUID(), now: new Date().toISOString() });
  await applyPlan(plan, stores);
  return plan.summary;
});

export const importBackup = (backup, replace) => write(async (stores) => {
  if (replace) {
    // Lo reemplazado queda guardado en la misma transacción: se puede recuperar desde Datos.
    const [categories, notes] = [await wait(stores.categories.getAll()), await wait(stores.notes.getAll())];
    if (notes.length) {
      stores.meta.put({ categories, notes }, "replaced");
      stores.meta.put({ at: new Date().toISOString(), count: notes.length }, "replacedInfo");
    }
    stores.notes.clear();
    stores.categories.clear();
    stores.categories.add({ id: DEFAULT_CATEGORY_ID, name: DEFAULT_CATEGORY });
  }
  const plan = planBackupImport(
    backup, await wait(stores.categories.getAll()), await wait(stores.notes.getAll()),
    () => crypto.randomUUID());
  await applyPlan(plan, stores);
  return plan;
});

/** Vuelve a los datos que había antes del último «Reemplazar todo». */
export const restoreReplaced = () => write(async ({ categories, notes, meta }) => {
  const saved = await wait(meta.get("replaced"));
  if (!saved) throw new Error("No hay datos anteriores que recuperar.");
  categories.clear();
  notes.clear();
  for (const category of saved.categories) categories.add(category);
  for (const note of saved.notes) notes.put(note);
  meta.delete("replaced");
  meta.delete("replacedInfo");
});

export const markExported = (time) => transaction("readwrite", ({ meta }) =>
  wait(meta.put(time, "lastExportAt")));
