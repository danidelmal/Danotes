// Interfaz. Los datos del usuario se muestran solo con textContent o value.
import * as db from "./db.js";
import {
  DEFAULT_CATEGORY, DEFAULT_CATEGORY_ID, backupFilename, buildBackup, cleanTag, cleanTags, decodeUtf8, deriveTitle,
  excerpt, filterNotes, friendlyDate, highlight, listTags, needsBackupReminder, normalizeText, parseBackup,
  searchWords, sortCategories, summarizeNotes, tagKey,
} from "./logic.js";

const AUTOSAVE_MS = 1500;
const SEARCH_MS = 150;
const PAGE = 100;
const $ = (id) => document.getElementById(id);
const form = {
  title: $("title"), category: $("category"), favorite: $("favorite"), pinned: $("pinned"), content: $("content"),
};

const state = {
  categories: [{ id: DEFAULT_CATEGORY_ID, name: DEFAULT_CATEGORY }],
  notes: [],
  meta: {},
  view: { kind: "all" }, // kind: all, favorites, pinned, recent, archived, trash, category o tag (con id)
  sort: "updated",
};
let shown = PAGE;

// La nota abierta. `base` es el updatedAt guardado que conocemos (null: aún no existe).
// Hay cambios pendientes cuando `changes` va por delante de `saved`.
let editor = null;
let navigation = 0;
let autosaveTimer, searchTimer;
const channel = "BroadcastChannel" in window ? new BroadcastChannel("danotes-2") : null;

// ---------- Memoria de este dispositivo: dónde se quedó y borrador de emergencia ----------
// No contiene nada imprescindible: si falla, Danotes funciona igual.

const UI_KEY = "danotes-2-ui", DRAFT_KEY = "danotes-2-draft";
function readLocal(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function writeLocal(key, value) {
  try {
    if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(value));
  } catch { /* Sin espacio o bloqueado. */ }
}
const ui = { positions: {}, ...readLocal(UI_KEY) };
const rememberUi = (changes) => { Object.assign(ui, changes, { at: Date.now() }); writeLocal(UI_KEY, ui); };

/** Guarda el punto de lectura de la nota abierta. Se conservan las últimas 30. */
function rememberPosition() {
  // Con el editor oculto, el navegador da siempre desplazamiento 0.
  if (editor.base === null || !form.content.offsetParent) return;
  const { [editor.id]: _, ...others } = ui.positions;
  const entries = Object.entries(others).slice(-29);
  const { scrollTop, selectionStart } = form.content;
  rememberUi({ positions: { ...Object.fromEntries(entries), [editor.id]: [scrollTop, selectionStart, editor.base] } });
}

/** La base guarda de forma asíncrona y puede no terminar al cerrar: el borrador es inmediato. */
function keepDraft() {
  if (isDirty() && !isBlank()) writeLocal(DRAFT_KEY, { id: editor.id, base: editor.base, fields: { ...readForm(), title: form.title.value } });
}

// ---------- Cola: las operaciones con la base se ejecutan de una en una ----------
// Una tarea en cola no debe esperar a otra tarea en cola.

let queue = Promise.resolve();
function enqueue(task) {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

async function reload() {
  Object.assign(state, await db.loadAll());
  const { kind, id } = state.view;
  if (kind === "category" && !state.categories.some((c) => c.id === id)) state.view = { kind: "all" };
  if (kind === "tag" && !listTags(state.notes).some((tag) => tag.key === id)) state.view = { kind: "all" };
}

/** Escribe, recarga y avisa a las demás pestañas. */
const change = (operation) => enqueue(async () => {
  const result = await operation();
  channel?.postMessage("changed");
  await reload();
  followStored();
  return result;
});

// ---------- Diálogos ----------

let dialogs = Promise.resolve();
function ask(options) {
  const result = dialogs.then(() => showDialog(options));
  dialogs = result;
  return result;
}

function showDialog({ title, text, input = null, buttons }) {
  return new Promise((resolve) => {
    const dialog = $("dialog"), field = $("dialog-input");
    let answer = null;
    const finish = (value) => {
      answer = value !== null && input !== null ? field.value.trim() : value;
      dialog.close();
    };
    $("dialog-title").textContent = title;
    $("dialog-text").textContent = text;
    field.hidden = input === null;
    field.value = input ?? "";
    $("dialog-buttons").replaceChildren(...buttons.map(({ label, value, style = "" }) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.className = style;
      button.onclick = () => finish(value);
      return button;
    }));
    $("dialog-form").onsubmit = (event) => {
      event.preventDefault();
      if (input !== null) finish(true);
    };
    dialog.onclose = () => resolve(answer);
    dialog.showModal();
    if (input !== null) field.select();
  });
}

const CANCEL = { label: "Cancelar", value: null };
const inform = (title, text) => ask({ title, text, buttons: [{ label: "Aceptar", value: null, style: "primary" }] });
const confirmAction = (title, text, label, style = "primary") =>
  ask({ title, text, buttons: [CANCEL, { label, value: true, style }] });
const askText = (title, text, input = "") =>
  ask({ title, text, input, buttons: [CANCEL, { label: "Aceptar", value: true, style: "primary" }] });
/** Lista de opciones, una por línea. */
const choose = (title, text, buttons) => ask({ title, text, buttons: [...buttons, CANCEL] });
const confirmDiscard = (reason = "") =>
  confirmAction("Cambios sin guardar", `${reason}¿Descartar los cambios sin guardar?`, "Descartar", "danger");

// ---------- Presentación ----------

const STATUS = {
  saved: "Guardado ✓", pending: "● Cambios pendientes", saving: "Guardando…",
  conflict: "⚠ Sin guardar: elige qué versión conservar",
};
/** Una clave de STATUS, o un texto con su tipo: saved, error o vacío. */
function setStatus(text, kind = { saved: "saved", conflict: "error" }[text] ?? "") {
  $("status").textContent = STATUS[text] ?? text;
  $("status").dataset.kind = kind;
}

let toastTimer;
function toast(text, undo = null) {
  clearTimeout(toastTimer);
  const message = document.createElement("span");
  message.textContent = text;
  $("toast").replaceChildren(message);
  if (undo) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Deshacer";
    button.onclick = () => { $("toast").replaceChildren(); undo(); };
    $("toast").append(button);
  }
  toastTimer = setTimeout(() => $("toast").replaceChildren(), undo ? 8000 : 4000);
}

function element(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}
function icon(name, className = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  svg.setAttribute("class", `icon ${className}`);
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}
const hint = (text) => element("span", "sr", text);

function renderList(list, items) {
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  list.replaceChildren(...items.map(({ key, heading, current, onclick, children, options, className = "" }) => {
    if (heading) return element("li", "heading muted", heading);
    const button = element("button", "open", ...children);
    button.type = "button";
    button.dataset.key = key;
    if (current) button.setAttribute("aria-current", "true");
    button.onclick = onclick;
    const item = element("li", className, button);
    if (options) {
      const more = element("button", "icon-button", icon("more"));
      more.type = "button";
      more.setAttribute("aria-label", options.label);
      more.onclick = options.onclick;
      item.append(more);
    }
    return item;
  }));
  if (focused !== null) [...list.querySelectorAll(".open")].find((b) => b.dataset.key === focused)?.focus();
}

const VIEWS = [
  { kind: "all", name: "Todas", title: "Notas", icon: "notes", everyday: true },
  { kind: "favorites", name: "Favoritas", icon: "star", everyday: true },
  { kind: "pinned", name: "Fijadas", icon: "pin" },
  { kind: "recent", name: "Recientes", icon: "clock", everyday: true },
  { kind: "category", id: DEFAULT_CATEGORY_ID, name: DEFAULT_CATEGORY, icon: "inbox", everyday: true },
  { kind: "archived", name: "Archivadas", icon: "archive" },
  { kind: "trash", name: "Papelera", icon: "trash" },
];
const keyOf = ({ kind, id = "" }) => `${kind}:${id}`;
const isCurrentView = (view) => keyOf(view) === keyOf(state.view);

function viewName({ kind, id }) {
  const fixed = VIEWS.find((v) => keyOf(v) === keyOf({ kind, id }));
  if (fixed) return fixed.title ?? fixed.name;
  if (kind === "category") return state.categories.find((c) => c.id === id)?.name ?? "";
  return `#${listTags(state.notes).find((tag) => tag.key === id)?.name ?? ""}`;
}

/** Traduce la vista a los filtros de logic.js. */
function filterOf({ kind, id }) {
  return {
    categoryId: kind === "category" ? id : null,
    tag: kind === "tag" ? id : null,
    favoritesOnly: kind === "favorites",
    view: ["pinned", "recent", "archived", "trash"].includes(kind) ? kind : "all",
  };
}

function renderCategories() {
  const tags = listTags(state.notes);
  const counts = new Map();
  for (const note of state.notes) if (!note.deletedAt && !note.archivedAt) counts.set(note.categoryId, (counts.get(note.categoryId) ?? 0) + 1);
  const row = (view, name, symbol, count, extra = {}) => ({
    key: keyOf(view), current: isCurrentView(view), onclick: () => selectView(view),
    children: [icon(symbol), element("span", "label", name), element("span", "count", String(count))], ...extra,
  });
  const categories = sortCategories(state.categories);
  renderList($("view-list"), VIEWS.map((view) => row(view, view.name, view.icon,
    filterNotes(state.notes, state.categories, filterOf(view)).length, { className: view.everyday ? "wide-only" : "" })));
  renderList($("category-list"), categories.filter((c) => c.id !== DEFAULT_CATEGORY_ID).map((c) =>
    row({ kind: "category", id: c.id }, c.name, "organize", counts.get(c.id) ?? 0,
      { options: { label: `Opciones de la categoría ${c.name}`, onclick: () => categoryOptions(c) } })));
  renderList($("tag-list"), tags.map((tag) => row({ kind: "tag", id: tag.key }, tag.name, "tag", tag.count,
    { options: { label: `Opciones de la etiqueta ${tag.name}`, onclick: () => tagOptions(tag) } })));
  $("no-tags").hidden = tags.length > 0;

  // En pantallas estrechas, el filtro ofrece también la categoría o etiqueta que se está viendo.
  const quick = VIEWS.filter((v) => v.kind !== "trash");
  if (!quick.some(isCurrentView)) quick.push({ ...state.view, name: viewName(state.view) });
  $("filter").replaceChildren(...quick.map((view) => new Option(view.name, keyOf(view))));
  $("filter").value = keyOf(state.view);
  $("filter").onchange = () => selectView(quick.find((view) => keyOf(view) === $("filter").value));

  const selected = form.category.value;
  form.category.replaceChildren(...categories.map((c) => new Option(c.name, c.id)));
  setCategory(selected);
  $("tag-options").replaceChildren(...tags.map((tag) => new Option(tag.name)));
}

function setCategory(id) {
  form.category.value = state.categories.some((c) => c.id === id) ? id : DEFAULT_CATEGORY_ID;
}

function marked(text, words) {
  return words.length ? highlight(text, words).map((part) => (part.match ? element("mark", "", part.text) : part.text)) : [text];
}

function renderNotes() {
  const query = $("search").value, words = searchWords(query), { kind } = state.view;
  const names = new Map(state.categories.map((c) => [c.id, c.name]));
  const notes = filterNotes(state.notes, state.categories, { ...filterOf(state.view), query, sort: state.sort });
  const items = notes.slice(0, shown).map((note) => {
    const time = element("time", "", friendlyDate(state.sort === "created" ? note.createdAt : note.updatedAt));
    time.dateTime = state.sort === "created" ? note.createdAt : note.updatedAt;
    const first = element("span", "first");
    if (note.isPinned) first.append(icon("pin"), hint("Fijada. "));
    if (note.isFavorite) first.append(icon("star", "star"), hint("Favorita. "));
    first.append(element("span", "name", ...marked(note.title, words)), time);
    const children = [first], text = excerpt(note, words);
    if (text) children.push(element("span", words.length ? "excerpt match" : "excerpt", ...marked(text, words)));
    const details = [names.get(note.categoryId) ?? DEFAULT_CATEGORY, ...note.tags.map((tag) => `#${tag}`)].join(" · ");
    children.push(element("span", "details", ...marked(details, words)));
    return { key: note.id, current: note.id === editor.id, children, onclick: () => openNote(note.id), archived: note.archivedAt };
  });
  // Al buscar, las archivadas van al final y con su propio título.
  const firstArchived = items.findIndex((item) => item.archived);
  if (kind !== "archived" && kind !== "trash" && firstArchived >= 0) items.splice(firstArchived, 0, { heading: "Archivadas" });
  renderList($("note-list"), items);
  $("show-more").hidden = notes.length <= shown;
  $("view-name").textContent = viewName(state.view);
  $("empty-trash").hidden = kind !== "trash" || !notes.length;
  $("empty").hidden = notes.length > 0;
  $("empty").textContent = words.length ? "No se encontraron notas."
    : { trash: "La papelera está vacía.", archived: "No hay notas archivadas.", pinned: "Fija una nota para tenerla siempre arriba.",
      favorites: "Marca con la estrella tus notas importantes.", recent: "No hay notas modificadas en los últimos 7 días." }[kind]
      ?? "Aún no hay notas aquí.\nCrea la primera con «Nueva».";
  renderContinue(notes, words);
}

/** Ofrece volver a la última nota, salvo que ya esté abierta o sea la primera de la lista. */
function renderContinue(notes, words) {
  const last = state.notes.find((note) => note.id === ui.lastNoteId && !note.deletedAt);
  const useful = last && last.id !== editor.id && notes[0]?.id !== last.id && state.view.kind === "all" && !words.length;
  $("continue").hidden = !useful;
  if (useful) {
    $("continue").textContent = `Continuar: ${last.title}`;
    $("continue").onclick = () => openNote(last.id);
  }
}

function renderBackupInfo() {
  const last = state.meta.lastExportAt;
  $("last-export").textContent = `Última copia exportada: ${last ? friendlyDate(last) : "nunca"}`;
  $("backup-notice").hidden = !needsBackupReminder(state.meta);
  const replaced = state.meta.replacedInfo;
  $("recover-replaced").hidden = !replaced;
  if (replaced) $("recover-replaced").textContent = `Recuperar las ${replaced.count} notas de antes de reemplazar (${friendlyDate(replaced.at)})`;
}

function renderConflict() {
  const { conflict } = editor;
  $("conflict").hidden = !conflict;
  if (!conflict) return;
  const kept = conflict.current && !conflict.current.deletedAt;
  $("conflict-text").textContent = kept
    ? "Esta nota cambió en otra pestaña. ¿Qué versión quieres conservar?"
    : "Esta nota se eliminó en otra pestaña, pero aquí tienes cambios sin guardar.";
  $("use-other").textContent = kept ? "Usar la otra" : "Descartar la mía";
  setStatus("conflict");
}

/** Las notas de la papelera se leen, pero no se editan. */
function renderNoteState() {
  const { stored } = editor, trashed = Boolean(stored?.deletedAt), archived = Boolean(stored?.archivedAt);
  $("note-state").hidden = !(trashed || archived);
  $("note-state-text").textContent = trashed ? "En la papelera" : "Archivada";
  $("restore-note").textContent = trashed ? "Restaurar" : "Desarchivar";
  $("purge-note").hidden = !trashed;
  form.title.readOnly = form.content.readOnly = trashed;
  for (const field of [form.category, form.favorite, form.pinned, $("tag-input"), $("save")]) field.disabled = trashed;
  $("note-actions").disabled = editor.base === null;
  $("archive").hidden = trashed;
  $("archive").textContent = archived ? "Desarchivar" : "Archivar";
  $("restore").hidden = $("delete").hidden = trashed;
  $("note-dates").textContent = stored ? `Creada: ${longDate(stored.createdAt)}\nModificada: ${longDate(stored.updatedAt)}` +
    (archived ? `\nArchivada: ${longDate(stored.archivedAt)}` : "") + (trashed ? `\nEliminada: ${longDate(stored.deletedAt)}` : "") : "";
}
const longDate = (iso) => new Date(iso).toLocaleString("es-MX", { dateStyle: "medium", timeStyle: "short" });

function renderTags() {
  $("tags").replaceChildren(...editor.tags.map((tag) => {
    const button = element("button", "", element("span", "", `${tag} ×`));
    button.type = "button";
    button.disabled = Boolean(editor.stored?.deletedAt);
    button.setAttribute("aria-label", `Quitar etiqueta ${tag}`);
    button.onclick = () => { editor.tags = editor.tags.filter((name) => name !== tag); renderTags(); markDirty(); $("tag-input").focus(); };
    return element("li", "", button);
  }));
}

function render() {
  renderCategories();
  renderNotes();
  renderBackupInfo();
  renderConflict();
  renderNoteState();
  if (document.body.dataset.view === "data") renderStorage();
}

// ---------- Navegación ----------

const isNarrow = () => window.matchMedia("(max-width: 860px)").matches;
const SECTIONS = ["list", "categories", "data"];

function showSection(view) {
  const section = view === "editor" ? "list" : view;
  document.body.dataset.view = view;
  document.querySelectorAll("[data-section]").forEach((button) => {
    if (button.dataset.section === section) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
  });
  if (view === "data") renderStorage();
  rememberUi({ section: view });
}

function showView(view) {
  const previous = document.body.dataset.view;
  if (previous === view) return;
  if (previous === "editor") rememberPosition();
  showSection(view);
  // Así el botón Atrás del móvil vuelve a la lista en vez de salir.
  if (isNarrow()) {
    if (view === "list" || (SECTIONS.includes(view) && previous !== "list")) history.replaceState({ view }, "");
    else history.pushState({ view }, "");
  }
}

function goBack() {
  const { view } = document.body.dataset;
  if (view !== "list" && history.state?.view === view) history.back();
  else showView("list");
}

window.addEventListener("popstate", (event) => {
  if (document.body.dataset.view === "editor") rememberPosition();
  showSection(event.state?.view ?? "list");
  saveIfPending();
  renderNotes();
});

// ---------- Editor ----------

const isDirty = () => editor.changes > editor.saved;
const isBlank = () => !(form.title.value.trim() || form.content.value.trim());

/** Una nota nueva hereda la categoría que se está viendo o, si no hay, la última utilizada. */
const defaultCategory = () => (state.view.kind === "category" ? state.view.id : ui.lastCategoryId);
const defaultTags = () => (state.view.kind === "tag"
  ? listTags(state.notes).filter((tag) => tag.key === state.view.id).map((tag) => tag.name) : []);

function fillForm(note) {
  form.title.value = note?.title ?? "";
  form.content.value = note?.content ?? "";
  form.favorite.checked = note?.isFavorite ?? false;
  form.pinned.checked = note?.isPinned ?? false;
  setCategory(note ? note.categoryId : defaultCategory());
  editor.tags = note ? [...note.tags] : defaultTags();
  $("tag-input").value = "";
  renderTags();
}

function readForm() {
  return {
    title: deriveTitle(form.title.value, form.content.value),
    content: form.content.value,
    categoryId: form.category.value,
    isFavorite: form.favorite.checked,
    isPinned: form.pinned.checked,
    tags: editor.tags,
  };
}

/** Abre una nota, o una nueva si es null. El id se fija aquí para no duplicarla al guardar. */
function loadNote(note) {
  clearTimeout(autosaveTimer);
  editor = {
    id: note?.id ?? crypto.randomUUID(), base: note?.updatedAt ?? null,
    original: note, stored: note, tags: [], changes: 0, saved: 0, conflict: null, revive: false,
  };
  fillForm(note);
  form.content.scrollTop = 0;
  setStatus(note ? "saved" : "Se guarda sola al escribir");
  if (note && !note.deletedAt) rememberUi({ lastNoteId: note.id });
  renderNotes();
  renderConflict();
  renderNoteState();
}

function markDirty() {
  editor.changes++;
  setStatus(editor.conflict ? "conflict" : "pending");
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(saveIfPending, AUTOSAVE_MS);
}

function saveIfPending() {
  if (isDirty() && !isBlank() && !editor.conflict) saveNote();
}

/** Guarda sin diálogos. Devuelve false si no se pudo. */
function saveNote() {
  clearTimeout(autosaveTimer);
  return enqueue(async () => {
    const current = editor;
    if (current.conflict || current.stored?.deletedAt || isBlank()) return false;
    const changes = current.changes;
    if (changes === current.saved && current.base !== null) return true;
    setStatus("saving");
    try {
      const note = await db.saveNote({ id: current.id, ...readForm() }, current.base, current.revive);
      current.stored = note;
      current.revive = false;
      current.base = note.updatedAt;
      current.saved = changes; // Lo escrito mientras tanto sigue pendiente.
      state.notes = [...state.notes.filter((n) => n.id !== note.id), note];
      const now = new Date().toISOString();
      state.meta = { ...state.meta, firstChangeAt: state.meta.firstChangeAt ?? now, lastChangeAt: now };
      channel?.postMessage("changed");
      if (!isDirty()) writeLocal(DRAFT_KEY, null);
      rememberUi({ lastNoteId: note.id, lastCategoryId: note.categoryId });
      requestPersistence();
    } catch (error) {
      if (error instanceof db.ConflictError) {
        current.conflict = { current: error.current };
        if (current === editor) renderConflict();
      } else {
        console.error("No fue posible guardar la nota:", error?.name);
        if (current === editor) {
          keepDraft();
          setStatus(error?.name === "QuotaExceededError"
            ? "⚠ Error al guardar: no queda espacio en el navegador"
            : "⚠ Error al guardar. Tu texto sigue aquí: pulsa Guardar", "error");
        }
      }
      return false;
    }
    if (current === editor) {
      setStatus(isDirty() ? "pending" : "saved");
      renderNoteState();
    }
    renderCategories();
    renderNotes();
    renderBackupInfo();
    return true;
  });
}

/** Guarda lo pendiente antes de salir de la nota. False si hay que quedarse. */
async function leaveNote() {
  addTypedTag();
  while (isDirty()) {
    if (isBlank()) return editor.base === null || Boolean(await confirmDiscard("La nota está vacía. "));
    if (!(await saveNote())) {
      return Boolean(await confirmDiscard(editor.conflict
        ? "La nota cambió en otra pestaña. " : "No fue posible guardar la nota. "));
    }
  }
  return true;
}

async function openNote(id) {
  if (id !== editor.id) {
    const turn = ++navigation;
    if (!(await leaveNote()) || turn !== navigation) return;
    const note = state.notes.find((n) => n.id === id);
    if (!note) return;
    rememberPosition();
    loadNote(note);
    showView("editor");
    restorePosition(note);
    return;
  }
  showView("editor");
  restorePosition(state.notes.find((n) => n.id === id));
}

/** Vuelve al punto donde se dejó, si la nota no ha cambiado desde entonces. */
function restorePosition(note) {
  const [scrollTop, cursor, version] = ui.positions[note?.id] ?? [];
  if (version !== note?.updatedAt || cursor === undefined) return;
  form.content.setSelectionRange(cursor, cursor);
  form.content.scrollTop = scrollTop;
}

async function newNote() {
  const turn = ++navigation;
  if (!(await leaveNote()) || turn !== navigation) return;
  rememberPosition();
  if (["archived", "trash"].includes(state.view.kind)) selectView({ kind: "all" });
  loadNote(null);
  showView("editor");
  form.content.focus();
}

async function saveClicked() {
  if (isBlank()) {
    await inform("Danotes", "Escribe algo para guardar la nota.");
    form.content.focus();
  } else if (!(await saveNote()) && !editor.conflict) {
    await inform("Danotes", "No fue posible guardar la nota. El texto sigue en pantalla.");
  }
}

async function restoreOriginal() {
  const { original } = editor;
  if (!original) {
    if (editor.base !== null) setStatus("Esta nota es nueva: no hay una versión anterior");
    else if (isDirty() && await confirmDiscard()) loadNote(null);
    return;
  }
  const now = { ...readForm(), title: form.title.value };
  if (["title", "content", "categoryId", "isFavorite", "isPinned", "tags"].every((key) => JSON.stringify(now[key]) === JSON.stringify(original[key]))) {
    toast("La nota está como al abrirla.");
    return;
  }
  if (!(await confirmAction("Restaurar original", "¿Volver a la nota tal como estaba al abrirla?", "Restaurar"))) return;
  fillForm(original);
  markDirty();
  await saveNote();
}

/** Guarda lo pendiente y aplica un cambio de estado a la nota abierta. */
async function changeNote(id, changes, failure) {
  if (editor.id === id && isDirty() && !isBlank() && !editor.stored?.deletedAt && !(await saveNote())) return false;
  clearTimeout(autosaveTimer);
  try {
    await change(() => db.updateNote(id, changes));
  } catch {
    await inform("Danotes", failure);
    return false;
  }
  return true;
}

function closeNote() {
  loadNote(null);
  render();
  if (document.body.dataset.view === "editor") goBack();
}

async function deleteNote() {
  if (editor.base === null) return;
  const { id } = editor;
  if (!(await confirmAction("Eliminar nota", "La nota pasará a la papelera. Podrás restaurarla cuando quieras.", "Eliminar", "danger"))) return;
  if (!(await changeNote(id, { deletedAt: new Date().toISOString() }, "No fue posible eliminar la nota."))) return;
  closeNote();
  toast("Nota en la papelera.", () => reopen(id, { deletedAt: null }));
}

async function toggleArchive() {
  const { id, stored } = editor;
  if (!stored) return;
  const archivedAt = stored.archivedAt ? null : new Date().toISOString();
  if (!(await changeNote(id, { archivedAt }, "No fue posible cambiar la nota."))) return;
  if (archivedAt) {
    closeNote();
    toast("Nota archivada.", () => reopen(id, { archivedAt: null }));
  } else {
    render();
    toast("Nota desarchivada.");
  }
}

async function reopen(id, changes) {
  if (await changeNote(id, changes, "No fue posible restaurar la nota.")) { render(); await openNote(id); }
}

async function restoreNote() {
  if (!editor.stored?.deletedAt) return toggleArchive();
  const { id } = editor;
  if (!(await changeNote(id, { deletedAt: null }, "No fue posible restaurar la nota."))) return;
  loadNote(state.notes.find((note) => note.id === id) ?? null);
  render();
  toast("Nota restaurada.");
}

async function purge(ids, title, text) {
  if (!(await confirmAction(title, `${text} No se puede deshacer.`, "Eliminar definitivamente", "danger"))) return;
  try {
    await change(() => db.purgeNotes(ids));
  } catch {
    await inform("Danotes", "No fue posible eliminar. Las notas siguen en la papelera.");
    return;
  }
  if (editor.stored?.deletedAt) closeNote(); else render();
}
const purgeNote = () => purge([editor.id], "Eliminar definitivamente", "¿Eliminar esta nota para siempre?");
const emptyTrash = () => {
  const count = state.notes.filter((note) => note.deletedAt).length;
  return purge(null, "Vaciar papelera", `¿Eliminar para siempre ${count === 1 ? "la nota" : `las ${count} notas`} de la papelera?`);
};

function addTypedTag() {
  const input = $("tag-input"), typed = input.value.split(",").map(cleanTag).filter(Boolean);
  input.value = "";
  if (!typed.length) return;
  const tags = cleanTags([...editor.tags, ...typed], listTags(state.notes).map((tag) => tag.name));
  if (tags.length === editor.tags.length) return;
  editor.tags = tags;
  renderTags();
  markDirty();
}

async function copyContent() {
  try {
    await navigator.clipboard.writeText(form.content.value);
    toast("Contenido copiado.");
  } catch {
    toast("El navegador no permitió copiar.");
  }
}

function keepMine() {
  const { current } = editor.conflict;
  editor.base = current?.updatedAt ?? null;
  editor.stored = current ? { ...current, deletedAt: null } : null;
  editor.revive = Boolean(current?.deletedAt);
  editor.conflict = null;
  editor.changes++;
  renderConflict();
  saveClicked();
}

/**
 * Adopta los cambios que no tocan el contenido (archivo, etiqueta renombrada…). Si el contenido
 * guardado es otro, no hace nada: de eso se encarga syncFromOtherTab o el conflicto al guardar.
 */
function followStored() {
  const stored = state.notes.find((note) => note.id === editor.id);
  if (!stored || editor.conflict || stored.updatedAt !== editor.base) return;
  const before = editor.stored;
  editor.stored = stored;
  if (JSON.stringify(stored.tags) !== JSON.stringify(before?.tags) && !isDirty()) { editor.tags = [...stored.tags]; renderTags(); }
  if (stored.categoryId !== before?.categoryId && form.category.value === before?.categoryId) setCategory(stored.categoryId);
  if (!isDirty()) { form.favorite.checked = stored.isFavorite; form.pinned.checked = stored.isPinned; }
}

/** Otra pestaña cambió los datos. */
const syncFromOtherTab = () => enqueue(async () => {
  await reload();
  if (editor.base !== null && !editor.conflict) {
    const stored = state.notes.find((n) => n.id === editor.id) ?? null;
    const removed = !stored || (stored.deletedAt && !editor.stored?.deletedAt);
    if (removed || stored.updatedAt !== editor.base) {
      if (isDirty()) {
        editor.conflict = { current: stored };
      } else {
        loadNote(removed ? null : stored);
        setStatus(removed ? "La nota se eliminó en otra pestaña" : "Actualizada desde otra pestaña");
      }
    } else {
      followStored();
    }
  }
  render();
});

// ---------- Categorías, etiquetas y vistas ----------

function selectView({ kind, id }) {
  state.view = id === undefined ? { kind } : { kind, id };
  shown = PAGE;
  rememberUi({ view: state.view });
  // Una nota nueva sin empezar adopta la categoría o etiqueta que se está viendo.
  if (editor.base === null && !isDirty()) {
    setCategory(defaultCategory());
    editor.tags = defaultTags();
    renderTags();
  }
  renderCategories();
  renderNotes();
  $("list-scroll").scrollTop = 0;
  const { view } = document.body.dataset;
  if (view === "categories") goBack(); else if (view === "data") showView("list");
}

async function changeCategory(operation, failure) {
  try {
    await change(operation);
  } catch (error) {
    await inform("Danotes", error?.name === "ConstraintError" ? "Ya existe una categoría con ese nombre." : failure);
    return;
  }
  render();
}

/** Pide un nombre de categoría que no exista ya, sin distinguir mayúsculas ni acentos. */
async function askCategoryName(title, label, category = null) {
  const name = await askText(title, label, category?.name);
  if (!name || name === category?.name) return null;
  if (state.categories.some((c) => c.id !== category?.id && normalizeText(c.name) === normalizeText(name))) {
    await inform("Danotes", "Ya existe una categoría con ese nombre.");
    return null;
  }
  return name;
}

async function newCategory() {
  const name = await askCategoryName("Nueva categoría", "Nombre:");
  if (name) await changeCategory(() => db.createCategory(name), "No fue posible crear la categoría.");
}

async function categoryOptions(category) {
  const count = state.notes.filter((note) => note.categoryId === category.id).length;
  const action = await choose(category.name, count === 1 ? "1 nota, contando archivo y papelera." : `${count} notas, contando archivo y papelera.`,
    [{ label: "Renombrar", value: "rename" }, { label: "Eliminar", value: "delete", style: "danger-text" }]);
  if (action === "rename") {
    const name = await askCategoryName("Renombrar categoría", "Nuevo nombre:", category);
    if (name) await changeCategory(() => db.renameCategory(category.id, name), "No fue posible renombrar la categoría.");
  } else if (action === "delete" && await confirmAction("Eliminar categoría",
    `¿Eliminar «${category.name}»? No se borra ninguna nota: ${count === 1 ? "la suya pasa" : `sus ${count} notas pasan`} a «${DEFAULT_CATEGORY}».`, "Eliminar", "danger")) {
    await changeCategory(() => db.deleteCategory(category.id), "No fue posible eliminar la categoría.");
  }
}

async function tagOptions(tag) {
  const action = await choose(`#${tag.name}`, "", [{ label: "Renombrar", value: "rename" }, { label: "Quitar de todas las notas", value: "delete", style: "danger-text" }]);
  let name = null;
  if (action === "rename") {
    name = cleanTag((await askText("Renombrar etiqueta", "Nuevo nombre:", tag.name)) ?? "");
    if (!name || name === tag.name) return;
    const other = listTags(state.notes).find((t) => t.key === tagKey(name) && t.key !== tag.key);
    if (other && !(await confirmAction("Unir etiquetas", `Ya existe «${other.name}». ¿Unir las dos?`, "Unir"))) return;
    if (other) name = other.name;
  } else if (action !== "delete" || !(await confirmAction("Quitar etiqueta",
    `¿Quitar «${tag.name}» de todas las notas? Las notas se conservan.`, "Quitar", "danger"))) return;
  // Lo pendiente se guarda antes, para que el editor no devuelva la etiqueta antigua.
  addTypedTag();
  if (isDirty() && !isBlank() && !(await saveNote())) return;
  try {
    await change(() => db.changeTag(tag.key, name));
  } catch {
    await inform("Danotes", "No fue posible cambiar la etiqueta.");
    return;
  }
  if (name && state.view.kind === "all" && ui.view?.id === tag.key) state.view = { kind: "tag", id: tagKey(name) };
  rememberUi({ view: state.view });
  render();
}

// ---------- Importar y exportar ----------

function onFile(inputId, handler, title) {
  $(inputId).addEventListener("change", async (event) => {
    const [file] = event.target.files;
    if (!file) return;
    event.target.value = ""; // Permite volver a elegir el mismo archivo.
    try {
      await handler(decodeUtf8(await file.arrayBuffer()));
    } catch (error) {
      await inform(title, `No se importó nada. ${error?.message ?? ""}`);
    }
  });
}

async function importCsv(text) {
  if (!(await confirmAction("Importar CSV", "Se excluirá la posible información sensible. ¿Continuar?", "Importar"))) return;
  const summary = await change(() => db.importCsv(text));
  render();
  requestPersistence();
  await inform("Importación completada", summary);
}

async function importBackup(text) {
  const backup = parseBackup(text);
  const count = backup.notes.length;
  const { active, archived, trash, tags } = summarizeNotes(backup.notes);
  const lines = [
    `Fecha de la copia: ${backup.exportedAt ? longDate(backup.exportedAt) : "desconocida"}`,
    `Notas: ${active}` + (archived ? `; archivadas: ${archived}` : "") + (trash ? `; en la papelera: ${trash}` : ""),
    `Categorías: ${backup.categories.length}` + (tags ? `; etiquetas: ${tags}` : ""),
  ];
  const mode = await ask({
    title: "Importar copia",
    text: `${lines.join("\n")}\n\n` +
      "Combinar añade lo que falta y conserva la versión más reciente de cada nota. " +
      "Reemplazar borra primero todo lo que hay en este navegador.",
    buttons: [CANCEL, { label: "Reemplazar todo", value: "replace", style: "danger" },
      { label: "Combinar", value: "merge", style: "primary" }],
  });
  if (!mode) return;
  if (mode === "replace" && !(await confirmAction("Reemplazar todo",
    `Las ${state.notes.length} notas de este navegador se sustituyen por las ${count} de la copia. Podrás recuperarlas desde Datos hasta que vuelvas a reemplazar.`,
    "Reemplazar", "danger"))) return;
  if (!(await leaveNote())) return;
  const result = await change(() => db.importBackup(backup, mode === "replace"));
  loadNote(null);
  render();
  requestPersistence();
  await inform("Importación completada",
    `Notas nuevas: ${result.added}; actualizadas: ${result.updated}; sin cambios: ${result.unchanged}`);
}

async function exportBackup() {
  if (isDirty() && !isBlank() && !(await saveNote())) {
    await inform("Exportar copia", "Hay cambios que no se pudieron guardar. Resuélvelo antes de exportar.");
    return;
  }
  try {
    await enqueue(async () => {
      await reload();
      const now = new Date().toISOString();
      const backup = buildBackup(state.categories, state.notes, now);
      const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = backupFilename();
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      await db.markExported(now);
      state.meta = { ...state.meta, lastExportAt: now };
    });
    renderBackupInfo();
  } catch {
    await inform("Exportar copia", "No fue posible exportar la copia.");
  }
}

async function recoverReplaced() {
  const { count, at } = state.meta.replacedInfo ?? {};
  if (!count || !(await confirmAction("Recuperar notas", `Vuelven las ${count} notas que había el ${longDate(at)}. Las ${state.notes.length} actuales se borran: expórtalas antes si las necesitas.`, "Recuperar", "danger"))) return;
  if (!(await leaveNote())) return;
  try {
    await change(() => db.restoreReplaced());
  } catch {
    await inform("Recuperar notas", "No fue posible recuperarlas. Tus notas actuales no cambiaron.");
    return;
  }
  loadNote(null);
  render();
  toast("Notas recuperadas.");
}

// ---------- Almacenamiento, información y actualizaciones ----------

let persistenceRequested = false;
async function requestPersistence() {
  if (persistenceRequested) return;
  persistenceRequested = true;
  try { await navigator.storage?.persist?.(); } catch { /* Es solo una petición. */ }
}

let storageAvailable = true;
async function renderStorage() {
  const { usage } = await navigator.storage?.estimate?.().catch(() => ({})) ?? {};
  const persistent = await navigator.storage?.persisted?.().catch(() => false);
  const { active, archived, trash } = summarizeNotes(state.notes);
  const rows = [
    ["Estado", storageAvailable ? "Disponible" : "No disponible"],
    ["Notas", String(active)], ["Archivadas", String(archived)], ["En la papelera", String(trash)],
    ["Protegido contra borrado automático", persistent ? "Sí" : "No"],
  ];
  if (usage !== undefined) rows.push(["Espacio usado, con la aplicación", `${(usage / 1048576).toLocaleString("es-MX", { maximumFractionDigits: 1 })} MB`]);
  $("storage-info").replaceChildren(...rows.map(([name, value]) => element("div", "", element("dt", "", name), element("dd", "", value))));
}

async function showAbout() {
  await inform("Tus notas",
    "Las notas se guardan solo en este navegador y en este dispositivo. No se envían a GitHub ni se sincronizan.\n\n" +
    "Se pierden si borras los datos del sitio, y el navegador también podría borrarlas si falta espacio o pasas mucho tiempo sin abrir Danotes. " +
    "Exporta copias a menudo y guárdalas en un lugar privado.\n\n" +
    "Las notas y sus copias no están cifradas. No guardes contraseñas ni otras claves.");
}

let updating = false;
async function applyUpdate() {
  if (!(await leaveNote())) return;
  editor.saved = editor.changes; // Guardado o descartado por el usuario.
  const registration = await navigator.serviceWorker.getRegistration();
  if (registration?.waiting) {
    updating = true;
    registration.waiting.postMessage("activate");
  } else {
    location.reload();
  }
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const { serviceWorker } = navigator;
  const hadController = Boolean(serviceWorker.controller);
  const offer = () => { $("update-notice").hidden = false; };
  serviceWorker.addEventListener("controllerchange", () => {
    if (updating && !isDirty()) location.reload();
    else if (hadController) offer();
  });
  try {
    const registration = await serviceWorker.register("./sw.js", { updateViaCache: "none" });
    if (registration.waiting && serviceWorker.controller) offer();
    registration.addEventListener("updatefound", () => {
      const worker = registration.installing;
      worker?.addEventListener("statechange", () => {
        if (worker.state === "installed" && serviceWorker.controller) offer();
      });
    });
  } catch {
    console.warn("Danotes no estará disponible sin conexión.");
  }
}

// ---------- Eventos ----------

for (const field of Object.values(form)) field.addEventListener("input", markDirty);
$("search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { shown = PAGE; renderNotes(); $("list-scroll").scrollTop = 0; }, SEARCH_MS);
});
$("sort").addEventListener("change", () => { state.sort = $("sort").value; rememberUi({ sort: state.sort }); renderNotes(); });
$("show-more").addEventListener("click", () => { shown += PAGE; renderNotes(); });
$("tag-input").addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  if (event.key === "Enter" || event.key === ",") { event.preventDefault(); addTypedTag(); }
  else if (event.key === "Backspace" && !event.target.value && editor.tags.length) $("tags").lastElementChild.querySelector("button").focus();
});
$("tag-input").addEventListener("change", addTypedTag);
form.title.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); form.content.focus(); }
});
$("note-list").addEventListener("keydown", (event) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
  if (!step) return;
  event.preventDefault();
  const buttons = [...$("note-list").querySelectorAll(".open")];
  buttons[buttons.indexOf(document.activeElement) + step]?.focus();
});

const clicks = {
  save: saveClicked, restore: restoreOriginal, copy: copyContent, delete: deleteNote,
  "keep-mine": keepMine, "use-other": () => { loadNote(editor.conflict.current); },
  "new-category": newCategory, archive: toggleArchive, "restore-note": restoreNote, "purge-note": purgeNote,
  "empty-trash": emptyTrash, "recover-replaced": recoverReplaced, "note-actions": () => { renderNoteState(); $("note-menu").showModal(); },
  "export-backup": exportBackup, "backup-now": exportBackup,
  "import-backup": () => $("backup-file").click(), "import-csv": () => $("csv-file").click(),
  about: showAbout, "apply-update": applyUpdate, "close-menu": () => {},
};
for (const [id, handler] of Object.entries(clicks)) $(id).addEventListener("click", () => handler());
// Cualquier opción del menú lo cierra antes de actuar.
$("note-menu").addEventListener("click", (event) => {
  if (event.target === $("note-menu") || event.target.closest("button")) $("note-menu").close();
}, true);
document.querySelectorAll("[data-section]").forEach((b) => b.addEventListener("click", () => {
  if (document.body.dataset.view === b.dataset.section && b.dataset.section === "list") {
    if (state.view.kind !== "all") selectView({ kind: "all" }); else $("list-scroll").scrollTop = 0;
  } else if (b.dataset.section === "list") goBack();
  else { saveIfPending(); showView(b.dataset.section); }
}));
document.querySelectorAll("[data-new-note]").forEach((b) => b.addEventListener("click", newNote));
document.querySelectorAll("[data-back]").forEach((b) => b.addEventListener("click", goBack));
onFile("csv-file", importCsv, "Importar CSV");
onFile("backup-file", importBackup, "Importar copia");

/** Escape sale de donde se está: de la búsqueda o del editor. Lo escrito se guarda. */
function escape() {
  if (document.activeElement === $("search") && $("search").value) {
    $("search").value = "";
    renderNotes();
  } else if (document.body.dataset.view !== "list" || $("editor-panel").contains(document.activeElement)) {
    addTypedTag();
    saveIfPending();
    if (isNarrow() || document.body.dataset.view === "data") goBack(); else showView("list");
    ($("note-list").querySelector("[aria-current]") ?? $("search")).focus();
  }
}

document.addEventListener("keydown", (event) => {
  const command = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
  const key = event.key.toLowerCase();
  let action = null;
  if (command && key === "s") action = saveClicked;
  else if (command && key === "f") action = () => { showView("list"); $("search").focus(); };
  // La mayoría de los navegadores reservan Ctrl+N; Alt+N funciona siempre.
  else if ((command && key === "n") || (event.altKey && !event.ctrlKey && !event.metaKey && event.code === "KeyN")) action = newNote;
  else if (key === "escape" && !event.isComposing) action = escape;
  if (!action || document.querySelector("dialog[open]")) {
    if (command && key === "s") event.preventDefault();
    return;
  }
  event.preventDefault();
  if (!event.repeat) action();
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") { keepDraft(); rememberPosition(); saveIfPending(); }
  else render(); // «Hoy» y el recordatorio pueden haber cambiado.
});
window.addEventListener("pagehide", () => { keepDraft(); rememberPosition(); saveIfPending(); });

// Ajusta la altura cuando se abre el teclado del móvil y deja más espacio para escribir.
if (window.visualViewport) {
  const fit = () => {
    const { height, scale } = window.visualViewport;
    const keyboard = isNarrow() && scale < 1.01 && window.innerHeight - height > 150;
    document.body.classList.toggle("typing", keyboard && document.activeElement === form.content);
    if (keyboard) { document.documentElement.style.setProperty("--app-height", `${height}px`); window.scrollTo(0, 0); }
    else document.documentElement.style.removeProperty("--app-height");
  };
  window.visualViewport.addEventListener("resize", fit);
  form.content.addEventListener("focus", fit);
  form.content.addEventListener("blur", fit);
}
window.addEventListener("beforeunload", (event) => {
  if (!isDirty() || (isBlank() && editor.base === null)) return;
  saveIfPending();
  event.preventDefault();
});
channel?.addEventListener("message", () => syncFromOtherTab().catch(() => {}));

// ---------- Inicio ----------

/** Recupera texto que no llegó a guardarse al cerrar. Si la nota cambió después, se pregunta. */
function recoverDraft() {
  const draft = readLocal(DRAFT_KEY);
  writeLocal(DRAFT_KEY, null);
  if (!draft?.fields || typeof draft.fields.content !== "string" || typeof draft.fields.title !== "string") return false;
  const stored = state.notes.find((note) => note.id === draft.id) ?? null;
  if (stored && stored.title === deriveTitle(draft.fields.title, draft.fields.content) && stored.content === draft.fields.content) return false;
  const fields = { ...draft.fields, tags: cleanTags(Array.isArray(draft.fields.tags) ? draft.fields.tags : []) };
  loadNote(stored);
  editor.id = draft.id;
  fillForm(fields);
  editor.base = draft.base;
  markDirty();
  saveIfPending();
  toast("Se recuperó texto que no se había guardado.");
  return true;
}

/** Vuelve al punto donde se dejó, sin abrir nada inesperado. */
function resume() {
  const kinds = ["all", "favorites", "pinned", "recent", "archived"];
  const { view, sort, section, lastNoteId, at } = ui;
  if (kinds.includes(view?.kind) || (view?.kind === "category" && state.categories.some((c) => c.id === view.id)) ||
    (view?.kind === "tag" && listTags(state.notes).some((tag) => tag.key === view.id))) state.view = view;
  if ([...$("sort").options].some((option) => option.value === sort)) $("sort").value = state.sort = sort;
  if (isDirty() || editor.base !== null) return; // Ya se empezó a escribir.
  const recovered = recoverDraft();
  const last = state.notes.find((note) => note.id === lastNoteId && !note.deletedAt);
  const justLeft = section === "editor" && Date.now() - at < 30 * 60 * 1000;
  if (recovered) showView("editor");
  else if (last && (justLeft || !isNarrow())) {
    // En el móvil solo se reabre si se dejó hace poco; después, la lista ofrece «Continuar».
    loadNote(last);
    if (justLeft) showView("editor");
    restorePosition(last);
  } else if (isNarrow() && (section === "categories" || section === "data")) showView(section);
}

history.replaceState({ view: "list" }, "");
const previousUi = { ...ui };
loadNote(null);
showSection("list");
Object.assign(ui, previousUi);
render();
enqueue(reload).then(() => { resume(); render(); }, () => {
  storageAvailable = false;
  $("storage-notice").hidden = false;
});
registerServiceWorker();
