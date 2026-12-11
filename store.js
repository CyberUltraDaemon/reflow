// Local storage for the library: everything stays on this device.
// IndexedDB stores: docs (library entries), files (PDF blobs),
// cache (reflowed text), pos (reading positions).
// Falls back to memory when IndexedDB is unavailable (private modes, sandboxes).

const DB_NAME = 'reflow-reader';
const STORES = ['docs', 'files', 'cache', 'pos'];
const mem = Object.fromEntries(STORES.map((s) => [s, new Map()]));
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const s of STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
      };
      req.onsuccess = () => finish(req.result);
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
      setTimeout(() => finish(null), 4000);
    } catch (e) {
      finish(null);
    }
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run(store, mode, fn) {
  const db = await openDB();
  if (!db) return fn(null);
  try {
    const tx = db.transaction(store, mode);
    const result = await fn(tx.objectStore(store));
    if (mode === 'readwrite') {
      await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
    }
    return result;
  } catch (e) {
    console.warn('storage', store, e);
    return fn(null);
  }
}

export const db = {
  get: (store, key) => run(store, 'readonly', (os) => (os ? wrap(os.get(key)) : mem[store].get(key))),
  put: (store, key, val) => run(store, 'readwrite', (os) => (os ? wrap(os.put(val, key)) : mem[store].set(key, val))),
  del: (store, key) => run(store, 'readwrite', (os) => (os ? wrap(os.delete(key)) : mem[store].delete(key))),
  all: (store) => run(store, 'readonly', (os) => (os ? wrap(os.getAll()) : [...mem[store].values()])),
  // PDFs: stored as a Blob, or as plain bytes where Blobs cannot be stored (older Safari).
  async putFile(key, blob) {
    const idb = await openDB();
    if (!idb) { mem.files.set(key, blob); return; }
    const put = (val) => new Promise((res, rej) => {
      const tx = idb.transaction('files', 'readwrite');
      tx.objectStore('files').put(val, key);
      tx.oncomplete = () => res();
      tx.onerror = tx.onabort = () => rej(tx.error);
    });
    try { await put(blob); } catch (e) {
      try { await put(await blob.arrayBuffer()); } catch (e2) { console.warn('storage', e2); mem.files.set(key, blob); }
    }
  },
  async persistent() {
    try { return !!(await openDB()); } catch (e) { return false; }
  },
};

export function requestPersist() {
  try { navigator.storage?.persist?.().catch(() => {}); } catch (e) { /* not supported */ }
}

// Settings live in localStorage (small, synchronous).
const SKEY = 'reflow-settings-v1';
export const defaults = {
  size: 20, lead: 1.6, margin: 'm', font: 'serif', theme: 'auto',
  justify: false, pageNums: true, figures: true, awake: false,
};
export function loadSettings() {
  try {
    const raw = localStorage.getItem(SKEY);
    return raw ? { ...defaults, ...JSON.parse(raw) } : { ...defaults };
  } catch (e) {
    return { ...defaults };
  }
}
export function saveSettings(s) {
  try { localStorage.setItem(SKEY, JSON.stringify(s)); } catch (e) { /* storage full or blocked */ }
}

// Fast content fingerprint for a PDF: size plus samples spread over the file.
export async function fingerprint(blob) {
  const size = blob.size;
  const parts = [];
  const CH = 65536, N = 16;
  if (size <= CH * N) parts.push(blob);
  else for (let i = 0; i < N; i++) {
    const at = Math.floor((size - CH) * (i / (N - 1)));
    parts.push(blob.slice(at, at + CH));
  }
  const buf = new Uint8Array(await new Blob(parts).arrayBuffer());
  let h1 = 0xdeadbeef ^ size, h2 = 0x41c6ce57 ^ size;
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i];
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 'd' + (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36) + size.toString(36);
}
