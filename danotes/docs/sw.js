// Permite usar Danotes sin conexión. Las notas no pasan por aquí: están en IndexedDB.
// VERSION debe cambiar con cada cambio en docs/. tests/test_web.py lo comprueba e indica el valor.
const VERSION = "56227688f872";
const PREFIX = "danotes-2-";
const CACHE = PREFIX + VERSION;
const FILES = [
  "./", "./styles.css", "./app.js", "./db.js", "./logic.js", "./manifest.webmanifest",
  "./icons/icon-192.png", "./icons/icon-512.png", "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  // Los iconos no son imprescindibles: si falta uno, Danotes sigue funcionando sin conexión.
  const isIcon = (file) => file.startsWith("./icons/");
  const requests = (files) => files.map((file) => new Request(file, { cache: "reload" }));
  event.waitUntil(caches.open(CACHE).then(async (cache) => {
    await cache.addAll(requests(FILES.filter((file) => !isIcon(file))));
    await Promise.allSettled(requests(FILES.filter(isIcon)).map((request) => cache.add(request)));
  }));
});

self.addEventListener("activate", (event) => {
  // Otros proyectos de GitHub Pages comparten origen: solo se borran cachés de Danotes.
  event.waitUntil(caches.keys().then((names) => Promise.all(
    names.filter((name) => name.startsWith(PREFIX) && name !== CACHE).map((name) => caches.delete(name)))));
});

self.addEventListener("message", (event) => {
  if (event.data === "activate") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || !request.url.startsWith(self.registration.scope)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(request.mode === "navigate" ? "./" : request, { ignoreSearch: true });
    return cached ?? fetch(request);
  })());
});
