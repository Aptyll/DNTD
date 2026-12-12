// Tiny persistence layer: one versioned JSON blob per key in localStorage.
// Falls back to memory when localStorage is missing or blocked (private mode, Node tests),
// so the game still runs; progress then lasts only for the page session.

const PREFIX = 'dntd.';

export class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    this.map.set(k, String(v));
  }
  removeItem(k) {
    this.map.delete(k);
  }
}

export function defaultStorage() {
  try {
    const s = globalThis.localStorage;
    if (!s) return new MemoryStorage();
    const probe = PREFIX + 'probe';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return new MemoryStorage();
  }
}

export class Store {
  constructor(storage = defaultStorage()) {
    this.storage = storage;
    this.persistent = !(storage instanceof MemoryStorage);
  }
  /** Read a key; returns `fallback` when missing, unparsable or from another schema version. */
  read(key, version, fallback) {
    try {
      const raw = this.storage.getItem(PREFIX + key);
      if (!raw) return fallback;
      const obj = JSON.parse(raw);
      if (!obj || obj.v !== version) return fallback;
      return obj.data;
    } catch {
      return fallback;
    }
  }
  write(key, version, data) {
    try {
      this.storage.setItem(PREFIX + key, JSON.stringify({ v: version, data }));
      return true;
    } catch {
      return false; // quota or blocked: keep playing, just unsaved
    }
  }
  remove(key) {
    try {
      this.storage.removeItem(PREFIX + key);
    } catch {
      /* ignore */
    }
  }
}
