// Offline support. Bump VERSION whenever any app file changes so phones update.
const VERSION = 'reflow-v1';
const CORE = [
  './', './index.html', './styles.css', './app.js', './reflow.js', './store.js', './manifest.webmanifest',
  './icons/favicon.svg', './icons/icon-192.png', './icons/icon-512.png', './icons/maskable-512.png', './icons/apple-touch-icon.png',
  './lib/pdfjs/pdf.min.js', './lib/pdfjs/pdf.worker.min.js',
];
const EXTRA = [
  './lib/pdfjs/cmaps.pack',
  './lib/pdfjs/wasm/openjpeg.wasm', './lib/pdfjs/wasm/openjpeg_nowasm_fallback.js',
  './lib/pdfjs/wasm/jbig2.wasm', './lib/pdfjs/wasm/jbig2_nowasm_fallback.js',
  ...[
    'FoxitDingbats.pfb',
    'FoxitFixed.pfb',
    'FoxitFixedBold.pfb',
    'FoxitFixedBoldItalic.pfb',
    'FoxitFixedItalic.pfb',
    'FoxitSerif.pfb',
    'FoxitSerifBold.pfb',
    'FoxitSerifBoldItalic.pfb',
    'FoxitSerifItalic.pfb',
    'FoxitSymbol.pfb',
    'LiberationSans-Bold.ttf',
    'LiberationSans-BoldItalic.ttf',
    'LiberationSans-Italic.ttf',
    'LiberationSans-Regular.ttf',
  ].map((f) => './lib/pdfjs/standard_fonts/' + f),
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(CORE);
    await Promise.all(EXTRA.map((u) => cache.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== VERSION && key !== 'reflow-inbox') await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith(receiveShare(req));
    return;
  }
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    if (req.mode === 'navigate') {
      const shell = await cache.match(new URL('index.html', self.registration.scope).href);
      if (shell) return shell;
    }
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok && res.type === 'basic') cache.put(req, res.clone()).catch(() => {});
    return res;
  })());
});

// Android: PDFs shared from other apps arrive here, wait in a cache,
// and the app opens them on load.
async function receiveShare(req) {
  try {
    const form = await req.formData();
    const inbox = await caches.open('reflow-inbox');
    let i = 0;
    for (const f of form.getAll('pdf')) {
      if (!f || !f.size) continue;
      await inbox.put(new Request(`inbox/${Date.now()}-${i++}`), new Response(f, {
        headers: { 'content-type': 'application/pdf', 'x-name': encodeURIComponent(f.name || 'Shared.pdf') },
      }));
    }
  } catch (e) { /* nothing usable was shared */ }
  return Response.redirect(new URL('./#shared', self.registration.scope).href, 303);
}
