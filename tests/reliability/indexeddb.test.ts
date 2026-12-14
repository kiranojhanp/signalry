import { describe, expect, test } from "bun:test";

import { createIndexedDBStorage } from "../../src/persist/indexedDBStorage.js";

class FakeRequest {
  result: unknown = undefined;
  error: unknown = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
  onblocked: (() => void) | null = null;
}

interface FakeIndexedDBOptions {
  failOpenTimes?: number;
  blockOpen?: boolean;
}

function createFakeIndexedDB(options: FakeIndexedDBOptions = {}) {
  const data = new Map<string, unknown>();
  let opens = 0;
  let closes = 0;
  let transactions = 0;

  const makeDatabase = () => ({
    objectStoreNames: { contains: () => true },
    createObjectStore() {},
    close() {
      closes++;
    },
    transaction() {
      transactions++;
      const request = new FakeRequest();
      const transaction = {
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        objectStore: () => objectStore,
      };
      const objectStore = {
        get(key: string) {
          queueMicrotask(() => {
            request.result = data.get(key);
            request.onsuccess?.();
          });
          return request;
        },
        put(value: unknown, key: string) {
          queueMicrotask(() => {
            data.set(key, value);
            request.result = value;
            request.onsuccess?.();
            transaction.oncomplete?.();
          });
          return request;
        },
        delete(key: string) {
          queueMicrotask(() => {
            data.delete(key);
            request.onsuccess?.();
            transaction.oncomplete?.();
          });
          return request;
        },
      };
      return transaction;
    },
  });

  const indexedDB = {
    open() {
      opens++;
      const request = new FakeRequest();
      if (options.blockOpen) {
        queueMicrotask(() => {
          request.onblocked?.();
        });
      } else if (opens <= (options.failOpenTimes ?? 0)) {
        request.error = new Error("open failed");
        queueMicrotask(() => {
          request.onerror?.();
        });
      } else {
        queueMicrotask(() => {
          request.result = makeDatabase();
          request.onupgradeneeded?.();
          request.onsuccess?.();
        });
      }
      return request;
    },
  };

  return {
    indexedDB,
    data,
    stats: () => ({ opens, closes, transactions }),
  };
}

async function withFakeIndexedDB<T>(
  run: (fake: ReturnType<typeof createFakeIndexedDB>) => Promise<T>,
  options?: FakeIndexedDBOptions
): Promise<T> {
  const fake = createFakeIndexedDB(options);
  const globals = globalThis as unknown as { indexedDB?: unknown };
  const previous = globals.indexedDB;
  globals.indexedDB = fake.indexedDB;
  try {
    return await run(fake);
  } finally {
    if (previous === undefined) delete globals.indexedDB;
    else globals.indexedDB = previous;
  }
}

describe("reliability: IndexedDB adapter", () => {
  test("reads and writes values", async () => {
    await withFakeIndexedDB(async (fake) => {
      const adapter = createIndexedDBStorage("db", "store", 1);
      await adapter.setItem("key", { n: 1 });
      await expect(adapter.getItem("key")).resolves.toEqual({ n: 1 });
      expect(fake.data.get("key")).toEqual({ n: 1 });
    });
  });

  test("reuses and closes the IndexedDB connection", async () => {
    await withFakeIndexedDB(async (fake) => {
      const adapter = createIndexedDBStorage("db", "store", 1);
      await adapter.getItem("key");
      await adapter.setItem("key", { n: 1 });

      let stats = fake.stats();
      expect(stats.opens).toBe(1);
      expect(stats.closes).toBe(0);

      adapter.close();
      await new Promise((resolve) => setTimeout(resolve, 0));

      stats = fake.stats();
      expect(stats.closes).toBe(1);
    });
  });

  test("removeItem deletes one key", async () => {
    await withFakeIndexedDB(async (fake) => {
      const adapter = createIndexedDBStorage("db", "store", 1);
      await adapter.setItem("a", 1);
      await adapter.setItem("b", 2);
      await adapter.removeItem("a");
      expect(fake.data.has("a")).toBe(false);
      expect(fake.data.get("b")).toBe(2);
    });
  });

  test("retries open after a failed open instead of caching the rejection", async () => {
    await withFakeIndexedDB(async (fake) => {
      const adapter = createIndexedDBStorage("db", "store", 1);
      await expect(adapter.getItem("k")).rejects.toThrow("open failed");
      await adapter.setItem("k", 1);
      await expect(adapter.getItem("k")).resolves.toBe(1);
      expect(fake.stats().opens).toBe(2);
    }, { failOpenTimes: 1 });
  });

  test("blocked open rejects instead of hanging, and close() after failure is clean", async () => {
    await withFakeIndexedDB(async () => {
      const adapter = createIndexedDBStorage("db", "store", 1);
      await expect(adapter.getItem("k")).rejects.toThrow(/blocked/i);
      expect(() => adapter.close()).not.toThrow();
    }, { blockOpen: true });
  });
});
