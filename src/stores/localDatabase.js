const DB_NAME = "studysteady-local";
const DB_VERSION = 1;
let database;

export function openLocalDatabase() {
  if (!globalThis.indexedDB) return Promise.reject(new Error("浏览器不支持本地数据库"));
  if (database) return database;
  database = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("spaces")) db.createObjectStore("spaces", { keyPath: "id" });
      if (!db.objectStoreNames.contains("control")) db.createObjectStore("control");
    };
    request.onerror = () => { database = null; reject(request.error); };
    request.onblocked = () => { database = null; reject(new Error("请关闭其他页面后重试")); };
    request.onsuccess = () => {
      request.result.onversionchange = () => { request.result.close(); database = null; };
      resolve(request.result);
    };
  });
  return database;
}

export async function readSpace(id) {
  const db = await openLocalDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("spaces", "readonly");
    const req = tx.objectStore("spaces").get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

// One IndexedDB transaction commits the visible snapshot and its outbox together.
export async function changeSpace(id, update) {
  const db = await openLocalDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("spaces", "readwrite");
    const store = tx.objectStore("spaces");
    const request = store.get(id);
    let result;
    request.onsuccess = () => {
      try {
        result = update(request.result || null);
        if (result === null) store.delete(id);
        else store.put({ ...result, id });
      } catch (error) { tx.abort(); reject(error); }
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error || new Error("本地保存失败"));
    tx.onerror = () => {};
  });
}

export async function listSpaces() {
  const db = await openLocalDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("spaces", "readonly");
    const request = tx.objectStore("spaces").getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function readControl(key) {
  const db = await openLocalDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("control", "readonly");
    const request = tx.objectStore("control").get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function writeControl(key, value) {
  const db = await openLocalDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("control", "readwrite");
    if (value === undefined) tx.objectStore("control").delete(key);
    else tx.objectStore("control").put(value, key);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error("本地保存失败"));
    tx.onerror = () => {};
  });
}

// Keep the retry record even if the device loses power immediately after logout.
export async function commitLocalLogout(id, logout, expectedGeneration, discardPending) {
  const db = await openLocalDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["spaces", "control"], "readwrite");
    const spaces = tx.objectStore("spaces");
    const control = tx.objectStore("control");
    let failure;
    const spaceRequest = spaces.get(id);
    spaceRequest.onsuccess = () => {
      const record = spaceRequest.result;
      if (!record || record.generation !== expectedGeneration || (record.queue?.length && !discardPending)) {
        failure = new Error("账号数据已变化，请重新确认退出");
        tx.abort();
        return;
      }
      const request = control.get("pendingLogouts");
      request.onsuccess = () => {
        const pending = Array.isArray(request.result) ? request.result : [];
        control.put([...pending.filter((item) => item.grantId !== logout.grantId), logout], "pendingLogouts");
        spaces.delete(id);
        control.put("guest", "activeSpace");
      };
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(failure || tx.error || new Error("退出时本地清理失败"));
    tx.onerror = () => {};
  });
}

export async function removePendingLogout(grantId) {
  const db = await openLocalDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("control", "readwrite");
    const control = tx.objectStore("control");
    const request = control.get("pendingLogouts");
    request.onsuccess = () => control.put((request.result || []).filter((entry) => entry.grantId !== grantId), "pendingLogouts");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error("退出状态保存失败"));
    tx.onerror = () => {};
  });
}

export async function updatePendingLocalClear(id, add) {
  const db = await openLocalDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("control", "readwrite");
    const control = tx.objectStore("control");
    const request = control.get("pendingLocalClears");
    request.onsuccess = () => {
      const ids = (request.result || []).filter((entry) => entry !== id);
      if (add) ids.push(id);
      control.put(ids, "pendingLocalClears");
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error("本机清理状态保存失败"));
    tx.onerror = () => {};
  });
}
