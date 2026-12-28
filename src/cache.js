const DB_NAME = "opennews-cache";
const DB_VERSION = 1;
const MANIFEST_STORE = "manifests";
const PREVIEW_STORE = "previews";
const PREVIEW_TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_PREVIEWS = 4000;

const memoryStores = {
  [MANIFEST_STORE]: new Map(),
  [PREVIEW_STORE]: new Map()
};

let dbPromise = null;

function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve(null);
      return;
    }
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(MANIFEST_STORE)) db.createObjectStore(MANIFEST_STORE);
      if (!db.objectStoreNames.contains(PREVIEW_STORE)) db.createObjectStore(PREVIEW_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return dbPromise;
}

async function readRecord(storeName, key) {
  const db = await openDatabase();
  if (!db) return memoryStores[storeName].get(key) || null;
  return new Promise((resolve) => {
    try {
      const request = db.transaction(storeName, "readonly").objectStore(storeName).get(key);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => resolve(null);
    } catch (error) {
      resolve(null);
    }
  });
}

async function writeRecord(storeName, key, value) {
  memoryStores[storeName].set(key, value);
  const db = await openDatabase();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch (error) {
      resolve();
    }
  });
}

async function deleteRecord(storeName, key) {
  memoryStores[storeName].delete(key);
  const db = await openDatabase();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch (error) {
      resolve();
    }
  });
}

export async function getCachedManifest(url) {
  const record = await readRecord(MANIFEST_STORE, url);
  if (!record || typeof record.text !== "string") return null;
  return record;
}

export async function setCachedManifest(url, record) {
  await writeRecord(MANIFEST_STORE, url, record);
}

export async function getCachedPreview(link) {
  const record = await readRecord(PREVIEW_STORE, link);
  if (!record || typeof record.preview !== "string") return null;
  if (!record.storedAt || Date.now() - record.storedAt > PREVIEW_TTL) {
    deleteRecord(PREVIEW_STORE, link);
    return null;
  }
  return record.preview;
}

export async function setCachedPreview(link, preview) {
  await writeRecord(PREVIEW_STORE, link, { preview, storedAt: Date.now() });
}

export async function prunePreviewCache() {
  const db = await openDatabase();
  if (!db) {
    const memory = memoryStores[PREVIEW_STORE];
    if (memory.size > MAX_PREVIEWS) {
      const entries = [...memory.entries()].sort((a, b) => (a[1].storedAt || 0) - (b[1].storedAt || 0));
      for (const [key] of entries.slice(0, memory.size - MAX_PREVIEWS)) memory.delete(key);
    }
    return;
  }
  try {
    const entries = await new Promise((resolve) => {
      const tx = db.transaction(PREVIEW_STORE, "readonly");
      const request = tx.objectStore(PREVIEW_STORE).openCursor();
      const results = [];
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve(results);
          return;
        }
        results.push({ key: cursor.key, storedAt: (cursor.value && cursor.value.storedAt) || 0 });
        cursor.continue();
      };
      request.onerror = () => resolve(results);
    });
    if (entries.length <= MAX_PREVIEWS) return;
    entries.sort((a, b) => a.storedAt - b.storedAt);
    const toDelete = entries.slice(0, entries.length - MAX_PREVIEWS);
    await new Promise((resolve) => {
      const tx = db.transaction(PREVIEW_STORE, "readwrite");
      const store = tx.objectStore(PREVIEW_STORE);
      for (const entry of toDelete) store.delete(entry.key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch (error) {
    // Cache pruning is best effort.
  }
}
