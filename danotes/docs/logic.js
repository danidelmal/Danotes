// Funciones puras: no tocan la página ni la base de datos.

export const DEFAULT_CATEGORY = "Sin categoría";
export const DEFAULT_CATEGORY_ID = "sin-categoria";
export const BACKUP_FORMAT = "danotes";
export const BACKUP_VERSION = 2; // La 1 no tenía etiquetas, fijadas, archivo ni papelera. Se sigue aceptando.
const REMINDER_MS = 7 * 24 * 60 * 60 * 1000;

const firstChars = (text, count) => Array.from(text).slice(0, count).join("");
const unixLines = (text) => text.replace(/\r\n?/g, "\n");
const pad = (number) => String(number).padStart(2, "0");

// ---------- Notas ----------

export function deriveTitle(title, content) {
  return title.trim() || firstChars(content.trim().split("\n")[0].trim(), 80);
}

export function friendlyDate(iso, now = new Date()) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  if (date.toDateString() === now.toDateString()) {
    return `Hoy ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
}

export function normalizeText(text) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * Campos añadidos en la segunda versión. Las notas antiguas no los tienen: se completan al leer,
 * sin reescribir la base. `changedAt` avanza con cualquier cambio; `updatedAt`, solo con el contenido.
 */
export const NOTE_DEFAULTS = { tags: [], isPinned: false, archivedAt: null, deletedAt: null };
export const normalizeNote = (note) => ({ ...NOTE_DEFAULTS, ...note });
export const stampOf = (note) => (note.changedAt > note.updatedAt ? note.changedAt : note.updatedAt);

// ---------- Etiquetas ----------

export const cleanTag = (name) => firstChars(name.replace(/[,\s]+/g, " ").trim().replace(/^#+\s*/, ""), 40).trim();
export const tagKey = (name) => cleanTag(name).normalize("NFC").toLowerCase();

/** Limpia una lista de etiquetas: sin vacías ni repetidas por mayúsculas o espacios. */
export function cleanTags(tags, known = []) {
  const spelling = new Map(known.map((name) => [tagKey(name), name]));
  const result = new Map();
  for (const tag of tags) {
    const key = tagKey(tag);
    if (key && !result.has(key)) result.set(key, spelling.get(key) ?? cleanTag(tag));
  }
  return [...result.values()];
}

/** Las etiquetas existen mientras alguna nota las use. El recuento no incluye la papelera. */
export function listTags(notes) {
  const tags = new Map();
  for (const note of notes) {
    for (const name of note.tags ?? []) {
      const tag = tags.get(tagKey(name)) ?? { key: tagKey(name), name, count: 0 };
      if (!note.deletedAt) tag.count++;
      tags.set(tag.key, tag);
    }
  }
  return [...tags.values()].sort((a, b) => collator.compare(a.name, b.name));
}

/** Notas que cambian al renombrar una etiqueta, o al quitarla si `name` es null. */
export function planTagChange(notes, key, name) {
  const same = (tag) => tagKey(tag) === key;
  return notes.filter((note) => (note.tags ?? []).some(same)).map((note) => ({
    ...note,
    tags: cleanTags(name === null ? note.tags.filter((tag) => !same(tag)) : note.tags.map((tag) => (same(tag) ? name : tag))),
  }));
}

// ---------- Búsqueda, filtros y orden ----------

const collator = new Intl.Collator("es", { sensitivity: "base", numeric: true });
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
export const searchWords = (query) => normalizeText(query).split(/\s+/).filter(Boolean);

// El texto normalizado de cada nota se calcula una vez; al guardar, la nota es un objeto nuevo.
const searchable = new WeakMap();
function textOf(note) {
  if (!searchable.has(note)) searchable.set(note, normalizeText([note.title, note.content, ...(note.tags ?? [])].join("\n")));
  return searchable.get(note);
}

const byDate = (field) => (a, b) => (a[field] < b[field] ? 1 : a[field] > b[field] ? -1 : 0);

/**
 * `view`: all, pinned, recent, archived o trash. Al buscar fuera del archivo también aparecen las
 * archivadas, siempre al final. La papelera solo se ve en su propia vista.
 */
export function filterNotes(notes, categories, {
  categoryId = null, favoritesOnly = false, query = "", view = "all", tag = null, sort = "updated", now = Date.now(),
} = {}) {
  const names = new Map(categories.map((c) => [c.id, c.name]));
  const categoryText = new Map(categories.map((c) => [c.id, normalizeText(c.name)]));
  const words = searchWords(query);
  const since = new Date(now - RECENT_MS).toISOString();
  const nameOf = (note) => names.get(note.categoryId) ?? "";
  const compare = {
    updated: byDate("updatedAt"),
    created: byDate("createdAt"),
    title: (a, b) => collator.compare(a.title, b.title),
    category: (a, b) => collator.compare(nameOf(a), nameOf(b)) || byDate("updatedAt")(a, b),
  }[sort] ?? byDate("updatedAt");
  const group = (note) => (view === "trash" ? 0 : (view !== "archived" && note.archivedAt ? 2 : 0) + (note.isPinned ? 0 : 1));
  return notes
    .filter((note) =>
      Boolean(note.deletedAt) === (view === "trash") &&
      (view === "trash" || (view === "archived" ? Boolean(note.archivedAt) : !note.archivedAt || words.length > 0)) &&
      (view !== "pinned" || note.isPinned) &&
      (view !== "recent" || note.updatedAt >= since) &&
      (categoryId === null || note.categoryId === categoryId) &&
      (!favoritesOnly || note.isFavorite) &&
      (tag === null || (note.tags ?? []).some((name) => tagKey(name) === tag)) &&
      words.every((word) => textOf(note).includes(word) || (categoryText.get(note.categoryId) ?? "").includes(word)))
    .sort((a, b) => group(a) - group(b) || compare(a, b));
}

/** Divide un texto en trozos y marca los que coinciden, sin distinguir acentos ni mayúsculas. */
export function highlight(text, words) {
  let plain = "";
  const positions = [];
  let index = 0;
  for (const char of text) {
    const normal = normalizeText(char);
    for (let i = 0; i < normal.length; i++) positions.push(index);
    plain += normal;
    index += char.length;
  }
  positions.push(text.length);
  const ranges = [];
  for (const word of words) {
    for (let at = plain.indexOf(word); at >= 0; at = plain.indexOf(word, at + word.length)) {
      ranges.push([positions[at], positions[at + word.length]]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const parts = [];
  let end = 0;
  for (const [from, to] of ranges) {
    if (to <= end) continue;
    const start = Math.max(from, end);
    if (start > end) parts.push({ text: text.slice(end, start), match: false });
    parts.push({ text: text.slice(start, to), match: true });
    end = to;
  }
  if (end < text.length) parts.push({ text: text.slice(end), match: false });
  return parts;
}

/** Extracto en una línea; al buscar, empieza cerca de la primera coincidencia. */
export function excerpt(note, words = [], size = 160) {
  let text = note.content.replace(/\s+/g, " ").trim();
  if (text.startsWith(note.title)) text = text.slice(note.title.length).trim();
  let from = 0;
  if (words.length) {
    const plain = normalizeText(text);
    const found = words.map((word) => plain.indexOf(word)).filter((at) => at >= 0);
    if (found.length && Math.min(...found) > 60) from = text.indexOf(" ", Math.min(...found) - 40) + 1;
  }
  return (from > 0 ? "…" : "") + text.slice(from, from + size);
}

export function sortCategories(categories) {
  return [...categories].sort((a, b) => collator.compare(a.name, b.name));
}

// ---------- Datos sensibles (equivale a security.py) ----------

const SENSITIVE_PATTERNS = [
  // \b de JavaScript solo entiende ASCII; estos límites imitan los de Python.
  /(?<![\p{L}\p{N}_])(?:password|passwd|pwd|passcode|token|secret|api[_ -]?key|private[_ -]?key)(?![\p{L}\p{N}_])/iu,
  /(?<![\p{L}\p{N}_])https?:\/\/\S+/iu,
];
const SENSITIVE_FIELDS = new Set(["password", "passwd", "pwd", "passcode", "token", "secret", "note2"]);

export function containsSensitiveText(text) {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}

export function classifySensitiveFields(row) {
  for (const [key, value] of row) {
    if (SENSITIVE_FIELDS.has(key.trim().toLowerCase()) && value.trim()) return true;
    if (containsSensitiveText(`${key} ${value}`)) return true;
  }
  return false;
}

// ---------- CSV (equivale a migrate_csv) ----------

export function decodeUtf8(buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer); // También quita el BOM.
  } catch {
    throw new Error("El archivo no está guardado como UTF-8.");
  }
}

export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false, started = false;
  const endField = () => { row.push(field); field = ""; started = false; };
  const endRow = () => {
    if (row.length || field || started) { endField(); rows.push(row); }
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (char === '"' && !field && !started) {
      quoted = started = true;
    } else if (char === ",") {
      endField();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      endRow();
    } else {
      field += char;
    }
  }
  if (quoted) throw new Error("El CSV tiene unas comillas sin cerrar.");
  endRow();
  return rows;
}

/** Calcula qué se importaría. No escribe nada: un error aquí deja todo como estaba. */
export function planCsvImport(text, categories, notes, { newId, now }) {
  const [header, ...rows] = parseCsv(text);
  if (!header || !header.includes("ID") || !header.includes("Option")) {
    throw new Error("Encabezados CSV inválidos.");
  }
  const key = (...parts) => JSON.stringify(parts);
  const ids = new Map(categories.map((c) => [c.name, c.id]));
  const existing = new Set(notes.map((n) => key(n.title, n.content, n.categoryId)));
  const seen = new Set();
  const plan = { categories: [], notes: [] };
  let sensitive = 0, duplicate = 0;

  rows.forEach((values, index) => {
    if (values.slice(header.length).some((value) => value.trim())) {
      throw new Error(`El registro ${index + 1} tiene más columnas que el encabezado.`);
    }
    const row = new Map(header.map((name, i) => [name, values[i] ?? ""]));
    if (classifySensitiveFields(row)) { sensitive++; return; }
    const signature = JSON.stringify([...row]);
    if (seen.has(signature)) { duplicate++; return; }
    seen.add(signature);

    const get = (name) => (row.get(name) ?? "").trim();
    const option = get("Option") || DEFAULT_CATEGORY;
    const title = firstChars(get("note1") || get("ID") || option, 200);
    const content = unixLines([...row]
      .filter(([name, value]) => !["ID", "Option", "note1"].includes(name) && value)
      .map(([, value]) => value).join("\n"));
    if (ids.has(option) && existing.has(key(title, content, ids.get(option)))) { duplicate++; return; }
    if (!ids.has(option)) {
      const category = { id: newId(), name: option };
      ids.set(option, category.id);
      plan.categories.push(category);
    }
    plan.notes.push({
      id: newId(), title, content, categoryId: ids.get(option),
      isFavorite: false, createdAt: now, updatedAt: now,
    });
  });
  plan.summary = `Total: ${rows.length}; importados: ${plan.notes.length}; ` +
    `excluidos por posible información sensible: ${sensitive}; excluidos por duplicado: ${duplicate}`;
  return plan;
}

// ---------- Copias de seguridad ----------

export function buildBackup(categories, notes, exportedAt) {
  return { format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt, categories, notes: notes.map(normalizeNote) };
}

export function backupFilename(date = new Date()) {
  return `danotes-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.json`;
}

/** Valida la copia completa y la devuelve normalizada, o lanza un error comprensible. */
export function parseBackup(text) {
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("El archivo no es un JSON válido.");
  }
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const isText = (value) => typeof value === "string";
  const isId = (value) => isText(value) && value.length > 0;
  const isObject = (value) => value !== null && typeof value === "object";

  check(data?.format === BACKUP_FORMAT, "El archivo no es una copia de Danotes.");
  check(data.version === 1 || data.version === BACKUP_VERSION, "Esta copia es de una versión de Danotes no compatible.");
  check(Array.isArray(data.categories) && Array.isArray(data.notes), "La copia está incompleta.");

  const names = new Map(), usedNames = new Set();
  for (const category of data.categories) {
    check(isObject(category) && isId(category.id) && isText(category.name) && category.name.trim(),
      "La copia contiene una categoría inválida.");
    const name = category.name.trim();
    check(!names.has(category.id) && !usedNames.has(name), "La copia contiene categorías repetidas.");
    names.set(category.id, name);
    usedNames.add(name);
  }

  const date = (value) => {
    const parsed = isText(value) ? new Date(value) : new Date(NaN);
    check(!Number.isNaN(parsed.getTime()), "La copia contiene una fecha inválida.");
    return parsed.toISOString();
  };
  const dateOrNull = (value) => (value == null ? null : date(value));
  // Los campos nuevos solo se leen de copias que los tienen: así una copia antigua no los borra al combinar.
  const extras = (note) => {
    if (data.version === 1) return {};
    const tags = note.tags ?? [];
    check(Array.isArray(tags) && tags.every(isText) && ["boolean", "undefined"].includes(typeof note.isPinned),
      "La copia contiene una nota inválida.");
    return {
      tags: cleanTags(tags), isPinned: note.isPinned ?? false,
      archivedAt: dateOrNull(note.archivedAt), deletedAt: dateOrNull(note.deletedAt),
      ...(note.changedAt != null && { changedAt: date(note.changedAt) }),
    };
  };
  const noteIds = new Set();
  const notes = data.notes.map((note) => {
    check(isObject(note) && isId(note.id) && isText(note.title) && isText(note.content) &&
      typeof note.isFavorite === "boolean", "La copia contiene una nota inválida.");
    check(!noteIds.has(note.id), "La copia contiene notas repetidas.");
    check(note.categoryId == null || names.has(note.categoryId),
      "La copia contiene una nota con una categoría desconocida.");
    noteIds.add(note.id);
    const content = unixLines(note.content);
    return {
      id: note.id, title: deriveTitle(note.title, content) || "Sin título", content,
      categoryId: note.categoryId ?? null, isFavorite: note.isFavorite,
      createdAt: date(note.createdAt), updatedAt: date(note.updatedAt), ...extras(note),
    };
  });
  const exported = isText(data.exportedAt) ? new Date(data.exportedAt) : new Date(NaN);
  return {
    exportedAt: Number.isNaN(exported.getTime()) ? null : exported.toISOString(),
    categories: [...names].map(([id, name]) => ({ id, name })), notes,
  };
}

/** Recuento para mostrar antes de importar. */
export function summarizeNotes(notes) {
  const count = (test) => notes.filter(test).length;
  return {
    active: count((n) => !n.deletedAt && !n.archivedAt), archived: count((n) => !n.deletedAt && n.archivedAt),
    trash: count((n) => n.deletedAt), tags: listTags(notes).length,
  };
}

/** Une una copia validada con lo que ya hay. Para reemplazar, se llama con listas vacías. */
export function planBackupImport(backup, categories, notes, newId) {
  const byName = new Map(categories.map((c) => [c.name, c.id]));
  byName.set(DEFAULT_CATEGORY, DEFAULT_CATEGORY_ID);
  const usedIds = new Set([DEFAULT_CATEGORY_ID, ...categories.map((c) => c.id)]);
  const translated = new Map([[null, DEFAULT_CATEGORY_ID]]);
  const plan = { categories: [], notes: [], added: 0, updated: 0, unchanged: 0 };
  for (const { id, name } of backup.categories) {
    if (!byName.has(name)) {
      const category = { id: usedIds.has(id) ? newId() : id, name };
      usedIds.add(category.id);
      byName.set(name, category.id);
      plan.categories.push(category);
    }
    translated.set(id, byName.get(name));
  }
  const current = new Map(notes.map((n) => [n.id, n]));
  for (const note of backup.notes) {
    const mine = current.get(note.id);
    if (mine && stampOf(mine) >= stampOf(note)) { plan.unchanged++; continue; }
    plan[mine ? "updated" : "added"]++;
    plan.notes.push(normalizeNote({ ...mine, ...note, categoryId: translated.get(note.categoryId) }));
  }
  return plan;
}

export function needsBackupReminder({ firstChangeAt, lastChangeAt, lastExportAt }, now = Date.now()) {
  if (!lastChangeAt || (lastExportAt && lastChangeAt <= lastExportAt)) return false;
  return now - Date.parse(lastExportAt ?? firstChangeAt) > REMINDER_MS;
}
