// Crash recovery: workspaces put a serialised copy of unsaved documents here
// (IndexedDB) once a minute; on the next start they are offered back.

const DB = "cascade-studio-recovery";

function open() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("docs");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction("docs", mode);
    const req = fn(t.objectStore("docs"));
    t.oncomplete = () => resolve(req && req.result);
    t.onerror = () => reject(t.error);
  });
}

export function keep(key, entry) {
  return tx("readwrite", (s) => s.put({ ...entry, at: Date.now() }, key)).catch(() => {});
}

export function drop(key) {
  return tx("readwrite", (s) => s.delete(key)).catch(() => {});
}

export async function list(prefix) {
  try {
    const db = await open();
    return await new Promise((resolve) => {
      const out = [];
      const req = db.transaction("docs").objectStore("docs").openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return resolve(out);
        if (String(c.key).startsWith(prefix)) out.push({ key: c.key, ...c.value });
        c.continue();
      };
      req.onerror = () => resolve(out);
    });
  } catch {
    return [];
  }
}

export function enabled() {
  try {
    return JSON.parse(localStorage.getItem("cascade-studio:settings") || "{}").autosave !== false;
  } catch {
    return true;
  }
}
