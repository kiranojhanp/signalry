import { describe, expect, test } from "bun:test";

import { createStore } from "../../src/store/createStore.js";
import { persist } from "../../src/persist/persist.js";
import { createJSONStorage } from "../../src/persist/jsonStorage.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Minimal in-memory stand-in for localStorage. */
function fakeStorage(seed: Record<string, string> = {}) {
  const data: Record<string, string> = { ...seed };
  const storage = {
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
  } as unknown as Storage;
  return { data, storage };
}

const encode = (state: unknown, version = 1) =>
  JSON.stringify({ version, state });
const decode = (raw: string) => JSON.parse(raw);

type S = { n: number; inc: () => void };

describe("createJSONStorage error handling", () => {
  test("passes serialized strings through without parsing", async () => {
    const { storage } = fakeStorage({ k: "{not json" });
    const adapter = createJSONStorage(() => storage);
    await expect(adapter.getItem("k")).resolves.toBe("{not json");
  });

  test("failing setItem rejects instead of throwing synchronously", async () => {
    const adapter = createJSONStorage(() => ({
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    }) as unknown as Storage);
    let thrown: unknown;
    let promise: Promise<void> | undefined;
    try {
      promise = adapter.setItem("k", "v");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeUndefined();
    await expect(promise).rejects.toThrow("QuotaExceededError");
  });
});

describe("persist", () => {
  test("corrupt stored JSON does not crash store creation and reports a load error", async () => {
    const { storage } = fakeStorage({ s: "{not json" });
    const errors: string[] = [];

    const store = createStore<S>(
      persist<S>(
        (set) => ({ n: 0, inc: () => set((s) => ({ n: s.n + 1 })) }),
        {
          name: "s",
          storage: createJSONStorage(() => storage),
          onError: (_e, op) => errors.push(op),
        }
      )
    );
    await tick();

    expect(errors).toEqual(["load"]);
    store.inc();
    expect(store.n.value).toBe(1);
  });

  test("a storage failure on save is reported via onError, not thrown from the action", async () => {
    const errors: string[] = [];
    const failing = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    } as unknown as Storage;

    const store = createStore<S>(
      persist<S>(
        (set) => ({ n: 0, inc: () => set((s) => ({ n: s.n + 1 })) }),
        {
          name: "s",
          storage: createJSONStorage(() => failing),
          onError: (_e, op) => errors.push(op),
        }
      )
    );
    await tick();

    expect(() => store.inc()).not.toThrow();
    await tick();
    expect(store.n.value).toBe(1);
    expect(errors).toEqual(["save"]);
  });

  test("updates made before hydration are visible immediately (no stale reads)", () => {
    const { storage } = fakeStorage();
    const store = createStore<{ n: number; inc: () => void }>(
      persist<{ n: number; inc: () => void }>(
        (set, get) => ({ n: 0, inc: () => set({ n: get().n + 1 }) }),
        { name: "s", storage: createJSONStorage(() => storage) }
      )
    );

    store.inc();
    store.inc();
    store.inc();

    expect(store.n.value).toBe(3);
  });

  test("functional updates before hydration are applied once when nothing is stored", async () => {
    const { data, storage } = fakeStorage();
    const store = createStore<S>(
      persist<S>(
        (set) => ({ n: 0, inc: () => set((s) => ({ n: s.n + 1 })) }),
        { name: "s", storage: createJSONStorage(() => storage) }
      )
    );

    store.inc();
    store.inc();
    store.inc();
    await tick();

    expect(store.n.value).toBe(3); // not 6: no double application
    expect(decode(data.s).state.n).toBe(3);
  });

  test("functional updates before hydration are replayed on top of stored state", async () => {
    const { data, storage } = fakeStorage({ s: encode({ n: 10 }) });
    const store = createStore<S>(
      persist<S>(
        (set) => ({ n: 0, inc: () => set((s) => ({ n: s.n + 1 })) }),
        { name: "s", storage: createJSONStorage(() => storage) }
      )
    );

    store.inc();
    store.inc();
    store.inc();
    expect(store.n.value).toBe(3);

    await tick();

    expect(store.n.value).toBe(13);
    expect(decode(data.s).state.n).toBe(13);
  });

  test("stored state is loaded and onHydrated is called", async () => {
    const { storage } = fakeStorage({ s: encode({ n: 7 }) });
    let hydratedWith: unknown;
    const store = createStore<S>(
      persist<S>(
        (set) => ({ n: 0, inc: () => set((s) => ({ n: s.n + 1 })) }),
        {
          name: "s",
          storage: createJSONStorage(() => storage),
          onHydrated: (state) => {
            hydratedWith = (state as S).n;
          },
        }
      )
    );
    await tick();

    expect(store.n.value).toBe(7);
    expect(hydratedWith).toBe(7);
  });

  test("store.setState (from outside the actions) is persisted too", async () => {
    const { data, storage } = fakeStorage();
    const store = createStore<S>(
      persist<S>(
        (set) => ({ n: 0, inc: () => set((s) => ({ n: s.n + 1 })) }),
        { name: "s", storage: createJSONStorage(() => storage) }
      )
    );
    await tick();

    store.setState({ n: 5 });
    await tick();

    expect(store.n.value).toBe(5);
    expect(decode(data.s).state.n).toBe(5);
  });

  test("clearStorage during in-flight hydration still hydrates and saves later writes", async () => {
    let resolveGet: (v: unknown) => void = () => {};
    const data = new Map<string, unknown>();
    const storage = {
      getItem: (_k: string) => new Promise<unknown>((res) => { resolveGet = res; }),
      setItem: async (k: string, v: unknown) => { data.set(k, v); },
      removeItem: async (k: string) => { data.delete(k); },
    };
    const store = createStore<{ n: number }>(
      persist(() => ({ n: 0 }), { name: "clear-mid-flight", storage })
    );
    await tick(); // auto-hydration is now in flight, getItem pending
    await store.persist!.clearStorage();
    resolveGet(JSON.stringify({ version: 1, state: { n: 5 } }));
    await tick(); await tick();

    expect(store.persist!.hasHydrated()).toBe(true);
    expect(store.hydrated!.value).toBe(true);
    expect(store.getState().n).toBe(0); // stale load must not be applied

    store.setState({ n: 9 });
    await tick(); await tick();
    expect(JSON.parse(String(data.get("clear-mid-flight"))).state.n).toBe(9);
  });

  test("clearStorage before auto-hydration microtask still ends hydrated", async () => {
    const storage = {
      getItem: async (_k: string) => null,
      setItem: async (_k: string, _v: unknown) => {},
      removeItem: async (_k: string) => {},
    };
    const store = createStore<{ n: number }>(
      persist(() => ({ n: 0 }), { name: "clear-early", storage })
    );
    await store.persist!.clearStorage(); // synchronously, before auto-hydrate runs
    await tick(); await tick();
    expect(store.persist!.hasHydrated()).toBe(true);
  });

  test("throwing onRehydrateStorage callback is isolated: once, not a load error", async () => {
    const data = new Map([["cb-test", JSON.stringify({ version: 1, state: { n: 3 } })]]);
    const storage = {
      getItem: async (k: string) => data.get(k) ?? null,
      setItem: async (k: string, v: unknown) => { data.set(k, v as string); },
    };
    let outerCalls = 0;
    const callbackArgs: unknown[][] = [];
    const errors: string[] = [];
    const store = createStore<{ n: number }>(
      persist(() => ({ n: 0 }), {
        name: "cb-test",
        storage,
        onRehydrateStorage: () => {
          outerCalls++;
          return (state?: unknown, err?: unknown) => {
            callbackArgs.push([state, err]);
            throw new Error("post boom");
          };
        },
        onError: (e, op) => { errors.push(`${op}:${e.message}`); },
      })
    );
    await tick(); await tick();
    expect(outerCalls).toBe(1);
    expect(callbackArgs.length).toBe(1);
    expect(callbackArgs[0]?.[1]).toBeUndefined();
    expect(errors).toEqual([]);
    expect(store.getState().n).toBe(3);
    expect(store.persist!.hasHydrated()).toBe(true);
  });
});
