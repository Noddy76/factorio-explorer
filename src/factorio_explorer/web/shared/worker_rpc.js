/**
 * Shared promise-based RPC client for classic Web Workers using the
 * `{ id, type, payload }` -> `{ id, ok, result, error }` message contract.
 */

export function createWorkerRpc(workerUrl, { onError = null } = {}) {
  if (typeof Worker !== "function") {
    throw new Error("Web Workers are not available in this environment");
  }

  const worker = new Worker(workerUrl);
  let reqCounter = 0;
  const pending = new Map();
  let terminated = false;

  worker.onmessage = (ev) => {
    const { id, ok, result, error } = ev.data || {};
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error || "Worker error"));
  };

  worker.onerror = (ev) => {
    const err = new Error(ev && ev.message ? ev.message : "Worker crashed");
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
    if (typeof onError === "function") {
      onError(ev, err);
    }
  };

  function call(type, payload) {
    if (terminated) {
      return Promise.reject(new Error("Worker has been terminated"));
    }
    const id = ++reqCounter;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, type, payload });
    });
  }

  function terminate() {
    if (terminated) return;
    terminated = true;
    worker.terminate();
    const err = new Error("Worker terminated");
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
  }

  return { call, terminate, worker };
}
