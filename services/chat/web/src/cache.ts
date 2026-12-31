import { cacheChanges, mergeSeen, saved, type SavedState, type State } from "./store";

// The last state this device drew, kept in IndexedDB so the app opens to the last chat before the socket connects.
const DB = "bots";
const STORE = "state";
const KEY = "last";
const SEEN = "seen";

let connection: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  return connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { connection = undefined; };
      db.onversionchange = () => {
        db.close();
        connection = undefined;
      };
      resolve(db);
    };
    req.onerror = () => {
      connection = undefined;
      reject(req.error);
    };
  });
}

export async function load(): Promise<SavedState | null> {
  try {
    const db = await open();
    return await new Promise((resolve) => {
      const store = db.transaction(STORE).objectStore(STORE);
      const chat = store.get(KEY);
      const seen = store.get(SEEN);
      store.transaction.oncomplete = () => {
        const state = chat.result as SavedState | undefined;
        resolve(state ? { ...state, seen: mergeSeen(state.seen ?? {}, seen.result ?? {}) } : null);
      };
      store.transaction.onabort = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function save(state: State, previous: State | null): Promise<void> {
  const changed = cacheChanges(previous, state);
  if (!changed.chat && !changed.seen) return;
  try {
    const db = await open();
    const store = db.transaction(STORE, "readwrite").objectStore(STORE);
    if (changed.chat) store.put(saved(state), KEY);
    if (changed.seen) {
      // Merge inside one transaction so a slower window cannot undo another window's reads.
      const req = store.get(SEEN);
      req.onsuccess = () => {
        const stored: State["seen"] = req.result ?? {};
        const removed = Object.keys(previous?.seen ?? {}).filter((tab) => !Object.hasOwn(state.seen, tab));
        const next = mergeSeen(stored, state.seen);
        for (const tab of removed) delete next[tab];
        if (next !== stored || removed.length) store.put(next, SEEN);
      };
    }
  } catch {
    // a private window without storage: the app still works, it only opens slower
  }
}

export async function clear(): Promise<void> {
  try {
    const db = await open();
    const cleared = db.transaction(STORE, "readwrite");
    cleared.objectStore(STORE).clear();
    await new Promise((resolve) => { cleared.oncomplete = cleared.onabort = resolve; });
  } catch {
    // nothing kept
  }
}
