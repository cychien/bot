import type { State } from "./store";

// The last state this device drew, kept in IndexedDB so the app opens to the last chat before the socket connects.
const DB = "bots";
const STORE = "state";
const KEY = "last";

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

export async function load(): Promise<State | null> {
  try {
    const db = await open();
    return await new Promise((resolve) => {
      const req = db.transaction(STORE).objectStore(STORE).get(KEY);
      req.onsuccess = () => resolve((req.result as State | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function save(state: State): Promise<void> {
  try {
    const db = await open();
    const live = Object.fromEntries(Object.entries(state.live).map(([id, turn]) => [id, { ...turn, draft: "" }]));
    db.transaction(STORE, "readwrite").objectStore(STORE).put({ ...state, live }, KEY);
  } catch {
    // a private window without storage: the app still works, it only opens slower
  }
}

export async function clear(): Promise<void> {
  try {
    const db = await open();
    db.transaction(STORE, "readwrite").objectStore(STORE).delete(KEY);
  } catch {
    // nothing kept
  }
}
