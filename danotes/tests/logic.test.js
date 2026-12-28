import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_CATEGORY, DEFAULT_CATEGORY_ID, backupFilename, buildBackup, containsSensitiveText, decodeUtf8,
  deriveTitle, filterNotes, friendlyDate, needsBackupReminder, parseBackup, parseCsv, planBackupImport,
  planCsvImport, cleanTags, excerpt, highlight, listTags, normalizeNote, planTagChange, summarizeNotes,
} from "../docs/logic.js";

const base = { id: DEFAULT_CATEGORY_ID, name: DEFAULT_CATEGORY };
const note = (id, extra = {}) => ({
  id, title: id, content: "", categoryId: DEFAULT_CATEGORY_ID, isFavorite: false,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...extra,
});
const ids = () => { let n = 0; return () => `nuevo-${++n}`; };
const csv = (text, categories = [base], notes = []) =>
  planCsvImport(text, categories, notes, { newId: ids(), now: "2026-01-01T00:00:00.000Z" });

test("título a partir de la primera línea", () => {
  assert.equal(deriveTitle(" Hola ", "x"), "Hola");
  assert.equal(deriveTitle("", "\n  Primera \nresto"), "Primera");
  assert.equal(deriveTitle("", "😀".repeat(100)), "😀".repeat(80));
});

test("fechas en hora local", () => {
  const now = new Date(2026, 4, 6, 20, 0);
  assert.equal(friendlyDate(new Date(2026, 4, 6, 7, 5).toISOString(), now), "Hoy 07:05");
  assert.equal(friendlyDate(new Date(2026, 4, 5, 7, 5).toISOString(), now), "05/05/2026");
  assert.equal(backupFilename(now), "danotes-2026-05-06.json");
});

test("búsqueda sin mayúsculas ni acentos, filtros y orden", () => {
  const work = { id: "t", name: "Trabajo" };
  const notes = [
    note("a", { title: "Reunión" }),
    note("b", { categoryId: "t", isFavorite: true, updatedAt: "2026-02-01T00:00:00.000Z" }),
    note("c", { content: "una REUNION" }),
  ];
  const find = (options) => filterNotes(notes, [base, work], options).map((n) => n.id);
  assert.deepEqual(find({ query: "reunion" }), ["a", "c"]);
  assert.deepEqual(find({ query: "trabajo" }), ["b"]);
  assert.deepEqual(find({ favoritesOnly: true, query: "reunion" }), []);
  assert.equal(find({})[0], "b");
});

test("CSV: comillas, saltos de línea y líneas vacías", () => {
  assert.deepEqual(parseCsv('a,b\r\n"1,\n""x""",\r\n\r\n2,3'), [["a", "b"], ['1,\n"x"', ""], ["2", "3"]]);
  assert.deepEqual(parseCsv('a\n""\n'), [["a"], [""]]);
  assert.throws(() => parseCsv('a\n"sin cerrar'), /comillas/);
});

test("CSV: mismos resultados que las pruebas de Python", () => {
  const first = csv("ID,Option,note1,note2,note3\n1,General,seguro,,\n1,General,seguro,,\n3,Pass notes,usuario,contraseñavalor,web\n");
  assert.equal(first.summary, "Total: 3; importados: 1; excluidos por posible información sensible: 1; excluidos por duplicado: 1");
  const text = "ID,Option,note1,note3\n1,General,uno,a\n2,,dos,b\n";
  const plan = csv(text);
  assert.equal(plan.notes[1].categoryId, DEFAULT_CATEGORY_ID);
  assert.match(csv(text, [base, ...plan.categories], plan.notes).summary, /importados: 0/);
});

test("CSV: rechaza archivos inválidos", () => {
  assert.throws(() => csv(""), /Encabezados/);
  assert.throws(() => csv("ID,otra\n1,2\n"), /Encabezados/);
  assert.throws(() => csv("ID,Option\n1,a,sobra\n"), /más columnas/);
  assert.equal(csv("ID,Option\n1,a,\n").notes.length, 1);
  assert.throws(() => decodeUtf8(new Uint8Array([0x61, 0xff])), /UTF-8/);
  assert.equal(decodeUtf8(new Uint8Array([0xef, 0xbb, 0xbf, 0x49, 0x44])), "ID");
});

test("texto sensible", () => {
  for (const text of ["mi PASSWORD", "api-key", "ver https://a.es", "token: 1"]) assert.ok(containsSensitiveText(text), text);
  for (const text of ["tokens", "secretaría", "passwordñ", "http"]) assert.ok(!containsSensitiveText(text), text);
});

test("copia: ida y vuelta", () => {
  const work = { id: "t", name: "Trabajo" };
  const notes = [note("a", { categoryId: "t", isFavorite: true })];
  const backup = parseBackup(JSON.stringify(buildBackup([base, work], notes, "2026-01-01T00:00:00.000Z")));
  const plan = planBackupImport(backup, [], [], ids());
  assert.deepEqual(plan.notes, notes.map(normalizeNote));
  assert.deepEqual(plan.categories, [work]);
});

test("copia: combina por nombre de categoría y nota más reciente", () => {
  const backup = {
    categories: [{ id: "x", name: "Trabajo" }, { id: "t", name: "Otra" }],
    notes: [
      note("vieja", { title: "copia" }), note("nueva", { categoryId: "x" }),
      note("cambiada", { categoryId: "t", updatedAt: "2026-03-01T00:00:00.000Z" }),
    ],
  };
  const plan = planBackupImport(backup, [base, { id: "t", name: "Trabajo" }], [note("vieja"), note("cambiada")], ids());
  assert.deepEqual(plan.categories, [{ id: "nuevo-1", name: "Otra" }]);
  assert.deepEqual(plan.notes.map((n) => [n.id, n.categoryId]), [["nueva", "t"], ["cambiada", "nuevo-1"]]);
  assert.deepEqual([plan.added, plan.updated, plan.unchanged], [1, 1, 1]);
});

test("copia: rechaza contenido inválido", () => {
  const good = () => buildBackup([base], [note("a")], "");
  const bad = (edit) => { const data = good(); edit(data); return () => parseBackup(JSON.stringify(data)); };
  assert.doesNotThrow(bad(() => {}));
  assert.throws(() => parseBackup("{"), /JSON/);
  assert.throws(() => parseBackup("null"), /no es una copia/);
  assert.throws(bad((d) => { d.version = 3; }), /compatible/);
  assert.throws(bad((d) => { d.notes[0].updatedAt = "ayer"; }), /fecha/);
  assert.throws(bad((d) => { d.notes[0].categoryId = "no"; }), /desconocida/);
  assert.throws(bad((d) => { d.notes.push(d.notes[0]); }), /repetidas/);
  assert.throws(bad((d) => { d.notes[0].content = null; }), /inválida/);
});

test("recordatorio de copia", () => {
  const now = Date.parse("2026-01-20T00:00:00.000Z");
  const day = (n) => `2026-01-${n}T00:00:00.000Z`;
  assert.equal(needsBackupReminder({}, now), false);
  assert.equal(needsBackupReminder({ firstChangeAt: day("01"), lastChangeAt: day("02") }, now), true);
  assert.equal(needsBackupReminder({ firstChangeAt: day("01"), lastChangeAt: day("02"), lastExportAt: day("03") }, now), false);
  assert.equal(needsBackupReminder({ firstChangeAt: day("01"), lastChangeAt: day("19"), lastExportAt: day("18") }, now), false);
});

test("etiquetas: sin duplicados, recuento, renombrar y quitar", () => {
  assert.deepEqual(cleanTags(["  Ingeniería ", "ingeniería", "#Proyectos", "", "a,  b"]), ["Ingeniería", "Proyectos", "a b"]);
  assert.deepEqual(cleanTags(["PENDIENTES"], ["Pendientes"]), ["Pendientes"]);
  const notes = [note("a", { tags: ["Uno", "Dos"] }), note("b", { tags: ["uno"], deletedAt: "2026-01-02T00:00:00.000Z" }), note("c")];
  assert.deepEqual(listTags(notes), [{ key: "dos", name: "Dos", count: 1 }, { key: "uno", name: "Uno", count: 1 }]);
  assert.deepEqual(planTagChange(notes, "uno", "dos").map((n) => n.tags), [["dos"], ["dos"]]);
  assert.deepEqual(planTagChange(notes, "uno", null).map((n) => n.tags), [["Dos"], []]);
});

test("vistas: fijadas primero, archivo aparte y papelera oculta", () => {
  const day = (n) => `2026-02-${n}T00:00:00.000Z`;
  const notes = [
    note("a", { updatedAt: day("10") }), note("fija", { isPinned: true }), note("arch", { archivedAt: day("01"), updatedAt: day("12") }),
    note("borrada", { deletedAt: day("01") }), note("t", { tags: ["Casa"], updatedAt: day("09"), createdAt: day("09") }),
  ];
  const find = (options) => filterNotes(notes, [base], options).map((n) => n.id);
  assert.deepEqual(find({}), ["fija", "a", "t"]);
  assert.deepEqual(find({ view: "archived" }), ["arch"]);
  assert.deepEqual(find({ view: "trash" }), ["borrada"]);
  assert.deepEqual(find({ view: "pinned" }), ["fija"]);
  assert.deepEqual(find({ view: "recent", now: Date.parse(day("16")) }), ["a", "t"]);
  assert.deepEqual(find({ query: "a" }), ["fija", "a", "t", "arch"]);
  assert.deepEqual(find({ query: "CASA" }), ["t"]);
  assert.deepEqual(find({ tag: "casa" }), ["t"]);
  assert.deepEqual(find({ sort: "created" }), ["fija", "t", "a"]);
  assert.deepEqual(find({ sort: "title" }), ["fija", "a", "t"]);
});

test("coincidencias resaltadas y extracto", () => {
  const parts = (text, ...words) => highlight(text, words).map((p) => (p.match ? `[${p.text}]` : p.text)).join("");
  assert.equal(parts("Reunión y REUNION", "reunion"), "[Reunión] y [REUNION]");
  assert.equal(parts("reunio\u0301n 😀 fin", "reunion", "fin"), "[reunio\u0301n] 😀 [fin]");
  assert.equal(parts("abcd", "abc", "bcd"), "[abc][d]");
  assert.equal(parts("nada", "x"), "nada");
  assert.equal(excerpt(note("T", { content: "T\nuno  dos" })), "uno dos");
  assert.match(excerpt(note("T", { content: "palabra ".repeat(50) + "clave final" }), ["clave"]), /^….*clave final$/);
});

test("copia de la versión 1: se acepta y no borra etiquetas al combinar", () => {
  const old = { format: "danotes", version: 1, exportedAt: "2026-04-01T00:00:00.000Z", categories: [base],
    notes: [note("a", { title: "editada", updatedAt: "2026-04-01T00:00:00.000Z" })] };
  const mine = note("a", { tags: ["Casa"], isPinned: true });
  const [result] = planBackupImport(parseBackup(JSON.stringify(old)), [base], [mine], ids()).notes;
  assert.deepEqual([result.title, result.tags, result.isPinned], ["editada", ["Casa"], true]);
  assert.deepEqual(planBackupImport(parseBackup(JSON.stringify(old)), [base], [], ids()).notes[0].tags, []);
});

test("copia de la versión 2: conserva estado y valida los campos nuevos", () => {
  const full = note("a", { tags: ["Casa"], isPinned: true, archivedAt: "2026-02-01T00:00:00.000Z", changedAt: "2026-02-01T00:00:00.000Z", deletedAt: null });
  const backup = buildBackup([base], [full, note("b", { deletedAt: "2026-02-01T00:00:00.000Z" })], "2026-03-01T00:00:00.000Z");
  const parsed = parseBackup(JSON.stringify(backup));
  assert.equal(parsed.exportedAt, "2026-03-01T00:00:00.000Z");
  assert.deepEqual(parsed.notes[0], full);
  assert.deepEqual(summarizeNotes(parsed.notes), { active: 0, archived: 1, trash: 1, tags: 1 });
  const { updated } = planBackupImport(parsed, [base], [note("a")], ids());
  assert.equal(updated, 1); // Solo cambió su estado, pero es más reciente.
  backup.notes[0].tags = "Casa";
  assert.throws(() => parseBackup(JSON.stringify(backup)), /inválida/);
});
