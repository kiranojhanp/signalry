# Verified Bug Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> If you are an external agent without those skills (e.g. DeepSeek), ignore the line above and follow the steps sequentially, in order, one task at a time.

**Goal:** Fix the 10 verified bug groups from the 2026-12-14 codebase audit, each proven by a failing-then-passing regression test, with no public API changes.

**Architecture:** Twelve independent, small fixes, each inside the module that owns the bug. No new files except test additions inside existing test files. Tasks touch disjoint regions except where noted (Tasks 1→6 share the scheduler path; Tasks 2→5 share `persist.ts`; Tasks 4→11 share `createStore.ts`) — implement strictly in numeric order and commit per task so any task can be reviewed or reverted alone.

**Tech Stack:** TypeScript (strict, ESM with `.js` import suffixes), Bun test runner (`bun:test`), React 19 + happy-dom for one React test, `publint` for package checks.

**Spec:** The audit findings below (this document is self-contained; the executor does not need the original conversation). Every finding was reproduced against baseline commit `d648f6b` before being listed.

## Global Constraints

- Baseline before Task 1: `bun test` = **487 pass / 0 fail**, `bun run test:types` clean. Verify this first; if the baseline differs, stop and report.
- Zero runtime dependencies: do not add entries to `dependencies` (there are none today) and do not add devDependencies.
- `package.json` has `"sideEffects": false`, `"engines": { "node": ">=18" }`, optional peer `react >=18`. Do not add top-level side effects or APIs newer than what the codebase already uses.
- Preserve every public export, signature, and documented behavior. The only intended behavior *changes* are the bug fixes specified per task.
- Intentional behaviors that must **not** be "fixed": `deepEqual(0, -0) === true` (pinned by an existing test); effects created inside `batch()` defer their first run to batch end (pinned by existing queued-effect tests); store subscribers are notified via a coalesced microtask.
- Test style: `bun:test`, imports from `../../src/...js` (`.js` suffix even for `.ts` sources), React tests import `{ render, act, cleanup }` from `./harness.js` as in neighboring files.
- Per task: write the failing test first (TDD), run the *target file*, implement minimally, re-run target file, then run the full suite before committing.
- Commit per task with the exact message given. Do not bundle tasks into one commit. If a step's expected result differs from reality, stop and report the discrepancy instead of improvising a different API/behavior.

## Source Audit (evidence the fixes must satisfy)

| # | Bug | Reproduced symptom on baseline |
|---|-----|--------------------------------|
| 1 | Effects queued by `Signal.subscribe` listeners never drain | Listener writes `b`, effect on `b` still stale after the write and after `batch()` end; only flushes on a later unrelated write |
| 2 | `clearStorage()` during in-flight hydration bricks persistence | `hasHydrated()` stuck `false`; later `setState()` never reaches storage (0 writes) |
| 3 | Effect `dispose()` leaks nested effects when user cleanup throws | Nested effect still reacts to its signal after parent disposal threw |
| 4 | `getState()` inside `effect()`/`computed()` never tracks | Effect ran once (`[0]`) across 3 writes; computed over `getState()` computed once |
| 5 | Throwing `onRehydrateStorage` callback double-invoked, misreported as load error, escapes as unhandled rejection | `onError` got `load: post boom`; callback ran twice; second throw crashed the process |
| 6 | Scheduler flush guard strands queued watchers | Victim queued behind a looping effect at guard throw never ran again, even after its signal changed |
| 7 | `useStoreHydration` conditional hook | Switching `Provider` store plain→persisted logged React "change in the order of Hooks" |
| 8 | IndexedDB caches failed open; blocked open hangs | `indexedDB.open` called once for two `getItem`s; both rejected with the first error |
| 9 | `deepEqual` false positives | `deepEqual(new Error("a"), new Error("b")) === true`; store with `deepEquality:true` silently dropped `setState({err: new Error("second")})` |
| 10 | Small fry: pre-aborted `asyncComputed` runs `fn`; `set()` during init throws raw `TypeError`; throwing `Signal` custom `equals` escapes setter | `fn` call count 1 despite pre-aborted signal; `TypeError: … hasOwnProperty.call(store)`; `equals boom` propagated out of the setter |

## Review Focus

Inputs/conditions the spec implies but a naive fix would break — each is pinned by a test in the owning task:

1. A `Signal.subscribe` listener that writes its *own* signal must still trip the existing listener iteration guard, not loop forever (Task 1).
2. `clearStorage()` called *before* the auto-hydration microtask runs, and `rehydrate()` called after a mid-flight clear, must both end in a correctly hydrated store (Task 2).
3. An effect cleanup that throws during a normal *re-run* (not dispose) keeps today's behavior: logged, effect not torn down, next change still delivered (Task 3).
4. `getState()` tracking must not break snapshot identity caching (`getState() === getState()` until a write) or React's `getSnapshot`, which calls it during render (Task 4).
5. IndexedDB `close()` after a *failed* open must not produce an unhandled rejection, and a later operation must retry the open (Task 8).

---

## File Structure

- `src/core/signal.ts` — Task 1 (listener flush drain), Task 12 (equals guard)
- `src/core/reactive/scheduler.ts` — Task 6 (flush guard queue cleanup), Task 3 (only if the fix belongs there — see task)
- `src/core/effect.ts` — Task 3 (dispose teardown)
- `src/store/createStore.ts` — Task 4 (trackable `getState()`), Task 11 (init guard in `set`)
- `src/persist/persist.ts` — Task 2 (clear-during-hydration), Task 5 (callback isolation)
- `src/persist/indexedDBStorage.ts` — Task 8 (open retry, blocked handling)
- `src/core/asyncComputed.ts` — Task 9 (pre-aborted signal)
- `src/utils/equality.ts` — Task 10 (`deepEqual` semantics)
- `src/react/index.ts` — Task 7 (unconditional hook)
- Tests: `tests/core/signal.test.ts`, `tests/core/effect.test.ts`, `tests/store/createStore.test.ts`, `tests/persist/persist.test.ts`, `tests/reliability/indexeddb.test.ts`, `tests/core/async-computed.test.ts`, `tests/utils/equality.test.ts`, `tests/react/react-hooks-edge-cases.test.tsx`
- Docs: `docs/reactivity.md` (Task 4 sentence only)

---

### Task 1: Drain effects queued by signal listeners

**Files:**
- Modify: `src/core/signal.ts` (`flushSignalListeners`, lines ~73-114; `notifyChange`, lines ~170-192)
- Test: `tests/core/signal.test.ts` (append a new `describe` block; it already imports `signal`, `effect`, `batch`, `flushEffects`)

**Interfaces:**
- Consumes: `drainQueue`, `queueSize` from `./reactive/scheduler.js` (already imported in `signal.ts`).
- Produces: after `flushSignalListeners()` returns normally, the watcher queue is empty (effects enqueued by listener writes have been delivered).

**Root cause:** `notifyChange()` early-returns while `flushingListeners` is true (line ~184), so listener writes only *enqueue* watchers; `flushSignalListeners()` never drains the queue. `docs/reactivity.md:261` promises listeners run "synchronously after the reactive graph drains" — downstream effects must therefore also complete before the outer write/batch returns.

- [x] **Step 1: Write the failing tests**

```ts
describe("signal listeners: downstream effects", () => {
  test("drains effects queued by listener writes, sync and batched", () => {
    const a = signal(0);
    const b = signal(0);
    const seen: number[] = [];
    const stop = effect(() => { seen.push(b.value); });
    a.subscribe((v) => { if (v !== 0) b.value = v * 10; });

    a.value = 2;
    expect(seen).toEqual([0, 20]); // synchronous: no flushEffects() call

    batch(() => { a.value = 3; });
    expect(seen).toEqual([0, 20, 30]); // delivered by batch end
    stop();
  });

  test("listener writing its own signal still hits the iteration guard", () => {
    const a = signal(0);
    a.subscribe((v) => { if (v > 0) a.value = v + 1; });
    expect(() => { a.value = 1; }).toThrow(/exceeded 100 iterations/);
  });

  test("chains listener -> effect -> listener -> effect synchronously", () => {
    const a = signal(0);
    const b = signal(0);
    const c = signal(0);
    const seenC: number[] = [];
    const stopB = effect(() => { if (b.value === 20) c.value = 99; });
    c.subscribe((v) => { if (v !== 0) seenC.push(v); });
    a.subscribe((v) => { if (v !== 0) b.value = v * 10; });
    a.value = 2;
    expect(seenC).toEqual([99]);
    stopB();
  });
});
```

(The second test should already pass on baseline — it pins the guard so the fix cannot reintroduce an infinite loop.)

- [x] **Step 2: Run tests to verify the first fails**

Run: `bun test tests/core/signal.test.ts`
Expected: first test FAILS with `seen` = `[0]`; second passes.

- [x] **Step 3: Implement the drain in `flushSignalListeners`**

Restructure the end of the `try` block in `flushSignalListeners` into a settle loop: **repeat { flush pending listener signals (existing `while` body); if `queueSize !== 0`, `drainQueue()` } until both the pending-listener set and the watcher queue are empty.** A single drain after the listener loop is *not* sufficient: effects delivered by that drain can write signals whose listeners are queued during the drain (the re-entrant `flushSignalListeners` call from `drainLoop`'s end hook returns immediately because `flushingListeners` is true), so the outer loop must pick those up. The existing 100-iteration listener guard (`iterations` counter) must still cap total listener rounds across the settle loop. Notes:
- `flushSignalListeners` is the single funnel for all three call paths (batch-end hook, `drainLoop` end hook, direct `notifyChange`), and `batchDepth` is `0` at all of them, so `drainQueue()`'s unconditional `batchDepth = 1 … = 0` is safe here.
- Do not swallow errors from `drainQueue()`; cycle errors must keep propagating through the existing `handleEffectError` in the signal setter.
- Do not change the `flushingListeners` early-return in `notifyChange`.

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/core/signal.test.ts`, then `bun test`
Expected: all pass (487 baseline + 3 new; the guard test already passed on baseline and must keep passing).

- [x] **Step 5: Commit**

```bash
git add src/core/signal.ts tests/core/signal.test.ts
git commit -m "fix(signal): drain effects queued by signal listeners"
```

---

### Task 2: `clearStorage()` during hydration must not brick the store

**Files:**
- Modify: `src/persist/persist.ts` (`clearStorage` in `persistApi`, lines ~203-212; early returns at ~120, ~144, ~177)
- Test: `tests/persist/persist.test.ts` (already imports `createStore`, `persist`; has a `tick()` helper)

**Interfaces:**
- Consumes: existing closure helpers `markHydrated()`, `flushPendingUpdates()`, `hydrationVersion`.
- Produces: after a mid-flight `clearStorage()`, `store.persist.hasHydrated()` is `true`, `store.hydrated.value` is `true`, the stale load result is **not** applied, and subsequent writes are persisted.

**Root cause:** `clearStorage()` only bumps `hydrationVersion`; the in-flight `hydrate()` then early-returns at three sites without `markHydrated()`/`flushPendingUpdates()`, and since `persistentSet` queues writes while `!isHydrated`, nothing is ever saved again.

- [x] **Step 1: Write the failing tests**

```ts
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
```

- [x] **Step 2: Run test to verify it fails**

Run: `bun test tests/persist/persist.test.ts`
Expected: first test FAILS (`hasHydrated()` is `false`, nothing saved).

- [x] **Step 3: Implement in `clearStorage`**

After `++hydrationVersion`, mark the store hydrated and flush queued updates, reusing existing closure helpers: `markHydrated(); flushPendingUpdates();` — placed before the `removeItem`/`setItem("")` logic. This is safe in all races because `hydrate()` resets `isHydrated/hydrated` at its start when a *newer* hydration legitimately runs (manual `rehydrate()`), and superseded hydrations early-return without touching the flags. Do not change the three early returns.

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/persist/persist.test.ts`, then `bun test`
Expected: all pass.

- [x] **Step 5: Commit**

```bash
git add src/persist/persist.ts tests/persist/persist.test.ts
git commit -m "fix(persist): clearStorage during hydration still marks store hydrated"
```

---

### Task 3: Effect disposal must complete even when the user cleanup throws

**Files:**
- Modify: `src/core/effect.ts` (`dispose` closure, lines ~163-168) — fix here, not in the scheduler, so `stopWatcher`'s throwing behavior for other callers stays unchanged
- Test: `tests/core/effect.test.ts`

**Interfaces:**
- Consumes: `stopWatcher(node)`, `disposeOwner(runOwner)` (existing imports).
- Produces: `dispose()` always runs owner teardown (nested effects stopped, `onCleanup` callbacks run); the cleanup's error still propagates to the `dispose()` caller afterward.

- [x] **Step 1: Write the failing tests**

```ts
test("dispose tears down nested effects even when cleanup throws", () => {
  const src = signal(0);
  let nestedRuns = 0;
  const dispose = effect(() => {
    effect(() => { nestedRuns++; src.value; });
    return () => { throw new Error("cleanup boom"); };
  });
  expect(() => dispose()).toThrow("cleanup boom"); // error still surfaces
  const before = nestedRuns;
  src.value = 1;
  expect(nestedRuns).toBe(before); // nested effect is gone
});

test("cleanup throwing on re-run is logged and does not tear down the effect", () => {
  const src = signal(0);
  const seen: number[] = [];
  const origError = console.error;
  console.error = () => {};
  try {
    let first = true;
    const dispose = effect(() => {
      seen.push(src.value);
      return () => { if (first) { first = false; throw new Error("rerun boom"); } };
    });
    src.value = 1; // cleanup throws during re-run delivery; must not throw to caller
    src.value = 2;
    expect(seen).toContain(2);
    dispose();
  } finally {
    console.error = origError;
  }
});
```

(The second test pins existing scheduler behavior and should pass before and after.)

- [x] **Step 2: Run test to verify the first fails**

Run: `bun test tests/core/effect.test.ts`
Expected: first test FAILS (`nestedRuns` increased after `src.value = 1`).

- [x] **Step 3: Implement try/finally in `dispose`**

In `src/core/effect.ts`, wrap the `stopWatcher(node)` call so `disposeOwner(runOwner)` runs in a `finally`. `disposeOwner` already catches and logs errors from each cleanup internally, so it will not mask the original error. Keep the `stopped` guard and `Symbol.dispose` assignment unchanged.

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/core/effect.test.ts`, then `bun test`
Expected: all pass.

- [x] **Step 5: Commit**

```bash
git add src/core/effect.ts tests/core/effect.test.ts
git commit -m "fix(effect): disposal completes teardown when cleanup throws"
```

---

### Task 4: Make `store.getState()` trackable inside effects/computeds

**Files:**
- Modify: `src/store/createStore.ts` (`getState`, `markChanged`, lines ~59-107)
- Modify: `docs/reactivity.md` (snapshot-cache section, ~line 230: add one sentence that `getState()` reads an internal version signal so effects/computeds reading it re-run on any store change)
- Test: `tests/store/createStore.test.ts` (add `effect`/`computed` imports from `../../src/core/effect.js` / `../../src/core/computed.js` if not present)

**Interfaces:**
- Consumes: existing `Signal` class already imported in `createStore.ts`.
- Produces: internal `versionSignal: Signal<number>` (name it exactly this), read via `.value` at the top of `getState()` and incremented in `markChanged()` after `stateVersion++`. No public API change.

**Root cause:** `getState()` returns a cached plain snapshot and (after the creation-time pre-build at line ~262) never reads any signal, so a surrounding effect/computed collects zero dependencies.

- [x] **Step 1: Write the failing tests**

```ts
test("getState() inside an effect re-runs on field writes and setState", () => {
  const store = createStore(() => ({ count: 0 }));
  const seen: number[] = [];
  const stop = effect(() => { seen.push(store.getState().count); });
  store.count.value = 1;
  store.setState({ count: 2 });
  store.count.value = 3;
  expect(seen).toEqual([0, 1, 2, 3]);
  stop();
});

test("computed over getState() recomputes on store changes", () => {
  const store = createStore(() => ({ count: 0 }));
  let runs = 0;
  const doubled = computed(() => { runs++; return store.getState().count * 2; });
  const seen: number[] = [];
  const stop = effect(() => { seen.push(doubled.value); });
  store.count.value = 1;
  store.count.value = 2;
  expect(seen).toEqual([0, 2, 4]);
  expect(runs).toBeGreaterThan(1);
  stop();
});
```

- [x] **Step 2: Run test to verify they fail**

Run: `bun test tests/store/createStore.test.ts`
Expected: both FAIL (`seen` stays `[0]`, `runs` stays 1).

- [x] **Step 3: Implement the version signal**

- Declare `const versionSignal = new Signal(0);` near `stateVersion` in `buildStore`.
- In `markChanged`: keep the existing order `stateVersion++; pendingChanges.set(key, value);` and bump the tick **last**: `versionSignal.value = stateVersion;`. Ordering is load-bearing — a tick write synchronously drains queued watchers via the signal setter's `notifyChange`, so an effect re-running `getState()` during that drain must already see the completed `pendingChanges` entry, or it will publish a snapshot missing this write and clear the map. Do not insert the bump between `stateVersion++` and `pendingChanges.set`.
- In `getState()`: first line after the `!store` initialization guard, read `versionSignal.value;` (value intentionally unused — the read is the dependency). Keep both snapshot paths (build + incremental) exactly as they are; do not start unwrapping fields on the cached path (that would defeat the documented incremental design and break the perf tests).
- Add the one doc sentence noted above.

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/store/createStore.test.ts tests/store/hot-path.test.ts tests/react`, then `bun test`
Expected: all pass — in particular hot-path snapshot-identity tests (`getState() === getState()` until a write) and all React tests (render-path `getState()` reads must be harmless).

- [x] **Step 5: Commit**

```bash
git add src/store/createStore.ts tests/store/createStore.test.ts docs/reactivity.md
git commit -m "fix(store): track getState() reads with an internal version signal"
```

---

### Task 5: Isolate persist user callbacks from storage-load errors

**Files:**
- Modify: `src/persist/persist.ts` (`hydrate()` success/catch tails and listener loops, lines ~86-89, ~110-115, ~169-183)
- Test: `tests/persist/persist.test.ts`

**Interfaces:**
- Produces: a private `safeCall(fn: () => void): void` helper inside the persist closure that runs `fn`, and on throw logs `console.error` (mirroring `disposeOwner`'s `"Cleanup failed:"` style) without rethrowing. Storage/parse/migrate/validate errors still go through `reportError(error, "load")` exactly as today.

**Pinned behavior decisions** (do not deviate): a throwing callback is **not** reported via `onError` (it is not a load failure); the callback is invoked **exactly once** per hydration; `hydrate()` resolves; hydration-finish listeners are notified exactly once; already-applied state stays applied.

- [x] **Step 1: Write the failing test**

```ts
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
```

- [x] **Step 2: Run test to verify it fails**

Run: `bun test tests/persist/persist.test.ts`
Expected: FAILS (callback invoked twice, `errors` contains `load:post boom`, and/or an unhandled rejection surfaces).

- [x] **Step 3: Implement `safeCall` and wrap callback sites**

Wrap every user-callback invocation in `hydrate()` with `safeCall`: `onHydrate` option + `hydrationListeners` loop (start), `onHydrated`, `postRehydrate?.(...)` in **both** the success tail and the `catch` tail, and `notifyFinish` (the `onFinishHydration` option + `finishHydrationListeners` loop — wrap inside `notifyFinish`). Also protect *obtaining* the callback: `const postRehydrate = currentOptions.onRehydrateStorage?.(stateBeforeHydration)` itself is user code outside the `try` — wrap that call so a throw logs via `safeCall`'s path and `postRehydrate` becomes `undefined`. Leave `reportError` calls for genuine storage errors untouched. Before finishing, grep `tests/persist/` for any existing expectation that a callback throw reaches `onError`; if one exists, update it to the pinned behavior above and note it in the commit body.

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/persist/persist.test.ts`, then `bun test`
Expected: all pass, no unhandled-rejection noise.

- [x] **Step 5: Commit**

```bash
git add src/persist/persist.ts tests/persist/persist.test.ts
git commit -m "fix(persist): isolate hydration callbacks from load errors"
```

---

### Task 6: Flush guard must leave the scheduler queue usable

**Files:**
- Modify: `src/core/reactive/scheduler.ts` (`drainLoop` guard branch, lines ~169-181)
- Test: `tests/core/effect.test.ts` (add `ReactiveError` import from `../../src/core/errors.js`)

**Interfaces:**
- Consumes: existing `runBatchEndHooks()`, `NodeFlag` (already imported).
- Produces: when the 100-iteration guard throws, every still-queued watcher's `Queued` flag is cleared and its queue slot nulled, `queueSize`/`head` are `0`, `batchDepth` is `0`, and batch-end hooks have run — before the `ReactiveError("EFFECT_FLUSH", …)` propagates.

- [x] **Step 1: Write the failing test**

```ts
test("flush guard does not strand other queued watchers", () => {
  const loop = signal(0);
  const trigger = signal(0);
  let runs = 0;
  const seenC: number[] = [];
  const stopLoop = effect(() => {
    runs++;
    const v = loop.value;
    if (v > 0) {
      loop.value = v + 1;                // self-enqueue first (ahead of victim)
      if (runs === 100) trigger.value = 1; // victim queued behind the looper
    }
  });
  const stopC = effect(() => { seenC.push(trigger.value); });
  runs = 0;
  seenC.length = 0;
  try {
    expect(() => batch(() => { loop.value = 1; })).toThrow(ReactiveError);
    trigger.value = 2;
    expect(seenC).toContain(2); // victim must be deliverable again
  } finally {
    stopLoop();
    stopC();
  }
});
```

- [x] **Step 2: Run test to verify it fails**

Run: `bun test tests/core/effect.test.ts`
Expected: FAILS (`seenC` empty even after `trigger.value = 2`).

- [x] **Step 3: Implement queue cleanup in the guard branch**

Replace the guard branch body (`queueSize = 0; head = 0; batchDepth = 0; throw …`) with: iterate the remaining queue entries starting at `head` for `queueSize` slots — for each non-null watcher clear `NodeFlag.Queued` (`w.flags &= ~NodeFlag.Queued`) and null the slot — then `queueSize = 0; head = 0; batchDepth = 0; runBatchEndHooks();` and throw the same `ReactiveError`. Keep the error code/message identical. (If `runBatchEndHooks()` itself throws, that error propagates instead of the guard error — acceptable, state is already consistent.)

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/core/effect.test.ts`, then `bun test`
Expected: all pass, including existing cycle-guard tests.

- [x] **Step 5: Commit**

```bash
git add src/core/reactive/scheduler.ts tests/core/effect.test.ts
git commit -m "fix(scheduler): clear queued flags when flush guard trips"
```

---

### Task 7: `useStoreHydration` must call hooks unconditionally

**Files:**
- Modify: `src/react/index.ts` (`useStoreHydration`, lines ~309-314)
- Test: `tests/react/react-hooks-edge-cases.test.tsx` (already imports `Provider`, `useStoreValue`, `render`, `act`, `screen`, `createStore`, `flushEffects`; add `useStoreHydration` and `persist` imports)

**Interfaces:**
- Consumes: module-local `const ALWAYS_HYDRATED = createSignal(true)` — `createSignal` is already imported in `src/react/index.ts` as `signal as createSignal`.
- Produces: `useStoreHydration` always calls `useSignalValue` exactly once per render, with `resolved.hydrated ?? ALWAYS_HYDRATED`.

- [x] **Step 1: Write the failing test**

```tsx
test("useStoreHydration survives switching between plain and persisted stores", async () => {
  const plain = createStore(() => ({ n: 0 }));
  const mem = new Map([["hook-order", JSON.stringify({ version: 1, state: { n: 1 } })]]);
  const persisted = createStore(
    persist(() => ({ n: 0 }), {
      name: "hook-order",
      storage: {
        getItem: async (k: string) => mem.get(k) ?? null,
        setItem: async () => {},
      },
    })
  );

  function View() {
    const hydrated = useStoreHydration();
    return <span data-testid="h">{hydrated ? "ready" : "loading"}</span>;
  }

  const { rerender } = render(
    <Provider store={plain}><View /></Provider>
  );
  expect(screen.getByTestId("h").textContent).toBe("ready");
  rerender(
    <Provider store={persisted}><View /></Provider>
  ); // must not throw / log a hooks-order error
  await act(async () => { await flushEffects(); });
  rerender(
    <Provider store={plain}><View /></Provider>
  );
  expect(screen.getByTestId("h").textContent).toBe("ready");
});
```

Note: also spy on `console.error` during the rerenders and assert no message matching `/order of Hooks|Rendered/`. On baseline React logs the error (and may throw in stricter setups); the test must fail there — if the baseline only logs, the console.error assertion is what fails. Either way Step 2 must demonstrate failure.

- [x] **Step 2: Run test to verify it fails**

Run: `bun test tests/react/react-hooks-edge-cases.test.tsx`
Expected: FAILS (hooks-order console error captured / thrown).

- [x] **Step 3: Implement**

Replace the early return with the unconditional call described under Interfaces. Keep the `as unknown as Signal<boolean>` cast style already in the function. Do not change `useStore`/`Provider`.

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/react/react-hooks-edge-cases.test.tsx`, then `bun test tests/react`
Expected: all pass, no hooks-order errors.

- [x] **Step 5: Commit**

```bash
git add src/react/index.ts tests/react/react-hooks-edge-cases.test.tsx
git commit -m "fix(react): call hooks unconditionally in useStoreHydration"
```

---

### Task 8: IndexedDB adapter retries failed opens; blocked opens reject

**Files:**
- Modify: `src/persist/indexedDBStorage.ts` (`getDatabase` caching, lines ~29-34; `openDB`, lines ~74-90; `close`, lines ~61-65)
- Test: `tests/reliability/indexeddb.test.ts` (extend its fake; default behavior of existing tests must not change)

**Interfaces:**
- Produces: `getDatabase()` returns a promise that clears the cache on rejection (next call re-opens); `openDB` rejects with an `Error` whose message matches `/blocked/i` when `onblocked` fires; `close()` never creates an unhandled rejection.

- [x] **Step 1: Extend the fake and write failing tests**

In `createFakeIndexedDB`, add an options param `{ failOpenTimes?: number; blockOpen?: boolean }` (default unchanged), add `onblocked: null` to `FakeRequest`, and in `open()`: if `blockOpen`, queueMicrotask `request.onblocked?.()` and never succeed/fail; else if `opens <= (failOpenTimes ?? 0)`, set `request.error = new Error("open failed")` and queueMicrotask `request.onerror?.()`; otherwise succeed as today.

```ts
test("retries open after a failed open instead of caching the rejection", async () => {
  await withFakeIndexedDB(async (fake) => {
    // pass { failOpenTimes: 1 } via the extended factory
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
```

(Adjust `withFakeIndexedDB` to forward the options to the factory.)

- [x] **Step 2: Run tests to verify they fail**

Run: `bun test tests/reliability/indexeddb.test.ts`
Expected: first test FAILS (second call reuses cached rejection, `opens` stays 1); second test FAILS (hangs or times out — wrap expectation so the test run itself reports failure rather than stalling forever; if it hangs, note that as the demonstrated failure and stop the run).

- [x] **Step 3: Implement**

- `getDatabase`: wrap the cached promise so rejection clears the cache: `database = openDB(...).catch((error) => { database = null; throw error; })`.
- `openDB`: add `request.onblocked = () => reject(new Error("IndexedDB open blocked by another connection"))`.
- `close`: change `void database.then((db) => db.close())` to swallow rejection, e.g. `void database.then((db) => db.close(), () => {})`, before nulling the cache.

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/reliability/indexeddb.test.ts`, then `bun test`
Expected: all pass (existing reuse/close/removeItem tests unchanged).

- [x] **Step 5: Commit**

```bash
git add src/persist/indexedDBStorage.ts tests/reliability/indexeddb.test.ts
git commit -m "fix(persist): retry failed IndexedDB opens and reject blocked opens"
```

---

### Task 9: Pre-aborted `asyncComputed` must not run `fn`

**Files:**
- Modify: `src/core/asyncComputed.ts` (effect creation line ~154 vs aborted check lines ~181-190)
- Test: `tests/core/async-computed.test.ts`

**Interfaces:**
- Produces: when `options.signal?.aborted` is already true at creation, `fn` is never invoked, `pending`/`failed` are `false`, `value` is `initialValue`, and `dispose()` remains idempotent.

- [x] **Step 1: Write the failing test**

```ts
test("does not run fn when the external signal is already aborted", () => {
  let calls = 0;
  const ac = asyncComputed(
    async () => { calls++; return 42; },
    { initialValue: 7, signal: AbortSignal.abort() }
  );
  expect(calls).toBe(0);
  expect(ac.value).toBe(7);
  expect(ac.pending.value).toBe(false);
  ac.dispose();
  expect(() => ac.dispose()).not.toThrow();
});
```

- [x] **Step 2: Run test to verify it fails**

Run: `bun test tests/core/async-computed.test.ts`
Expected: FAILS (`calls` is 1).

- [x] **Step 3: Implement**

Restructure creation order in `asyncComputed`: evaluate `const preAborted = !!options.signal?.aborted` **before** `effect(start)`; declare `disposed`/`removeExternalAbort` above that point; if `preAborted`, skip effect creation and set `disposed = true` with `stopEffect` a no-op; otherwise create the effect and attach the abort listener as today. Keep `abort()`/`refresh()` safe no-ops in the pre-aborted case (refresh after dispose must not resurrect the run — today `refresh()` only bumps `refreshTick`, which with no effect is harmless; preserve that).

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/core/async-computed.test.ts`, then `bun test`
Expected: all pass.

- [x] **Step 5: Commit**

```bash
git add src/core/asyncComputed.ts tests/core/async-computed.test.ts
git commit -m "fix(asyncComputed): do not run fn for a pre-aborted signal"
```

---

### Task 10: `deepEqual` must not equate Errors, Promises, class instances, or symbol-keyed differences

**Files:**
- Modify: `src/utils/equality.ts` (`equal()` fall-through, lines ~50-95; update the doc comment to state the pinned semantics)
- Test: `tests/utils/equality.test.ts`

**Pinned semantics** (deliberate decisions — do not deviate):
- Structural comparison only for: arrays, plain objects (prototype `Object.prototype` or `null`), `Date` (time), `RegExp` (source+flags via `String`), `Map` (keys by identity, values deep), `Set` (members by identity).
- `Error`: equal iff `name` and `message` are equal.
- Every other object (class instances, Promises, WeakMap/WeakSet, typed-array wrappers beyond arrays, etc.): identity only — already handled by the `a === b` fast path, so distinct references return `false`.
- Plain objects/arrays also compare own enumerable **symbol** keys.
- Unchanged: `deepEqual(0, -0) === true`, NaN handling, cyclic-pair tracking for the structural types above.

- [x] **Step 1: Write the failing tests**

```ts
test("non-structural types do not compare equal by accident", () => {
  expect(deepEqual(new Error("a"), new Error("b"))).toBe(false);
  expect(deepEqual(new Error("a"), new Error("a"))).toBe(true);
  class Foo { constructor(public x = 1) {} }
  expect(deepEqual(new Foo(), { x: 1 })).toBe(false);
  expect(deepEqual(new Foo(1), new Foo(1))).toBe(false); // identity only
  expect(deepEqual(Promise.resolve(1), Promise.resolve(2))).toBe(false);
  const sym = Symbol("k");
  expect(deepEqual({ [sym]: 1 }, { [sym]: 2 })).toBe(false);
  expect(deepEqual({ [sym]: 1 }, { [sym]: 1 })).toBe(true);
});
```

Also add a store-level test in `tests/store/createStore.test.ts`:
```ts
test("deepEquality store does not suppress replacing an Error field", () => {
  const store = createStore<{ err: Error }>()(
    () => ({ err: new Error("first") }),
    { deepEquality: true }
  );
  store.setState({ err: new Error("second") });
  expect(store.getState().err.message).toBe("second");
});
```

- [x] **Step 2: Run tests to verify they fail**

Run: `bun test tests/utils/equality.test.ts tests/store/createStore.test.ts`
Expected: new tests FAIL (all the `false` expectations currently return `true`).

- [x] **Step 3: Implement**

In `equal()`, after the existing `Date`/`RegExp`/`Map`/`Set` cases in the `switch`, add an `"[object Error]"` case comparing `name`/`message`. Replace the fall-through object comparison with: if not an array and not a plain object (`Object.getPrototypeOf` is `Object.prototype` or `null`), return `false`. For plain objects, compare string keys as today **plus** enumerable own symbols (`Object.getOwnPropertySymbols(v).filter(s => Object.prototype.propertyIsEnumerable.call(v, s))`), requiring equal counts and deep-equal values, and matching symbol presence on both sides. Update the doc comment to list these rules. Note: grep `src/` for other `deepEqual` consumers (only `createStore`'s `deepEquality` option today) and confirm no regression.

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/utils/equality.test.ts tests/store/createStore.test.ts`, then `bun test`
Expected: all pass, including the pre-existing `-0` and cyclic tests (verify cyclic plain-object tests still pass — the seen-pairs logic must remain for structural types).

- [x] **Step 5: Commit**

```bash
git add src/utils/equality.ts tests/utils/equality.test.ts tests/store/createStore.test.ts
git commit -m "fix(equality): stop deepEqual equating Errors, Promises, and class instances"
```

---

### Task 11: `set()` during store initialization must throw the intended error

**Files:**
- Modify: `src/store/createStore.ts` (`set` validation ~line 167; `getState` guard ~lines 74-79)
- Test: `tests/store/createStore.test.ts`

**Interfaces:**
- Produces: both `get()` and object-form `set()` during initialization throw `Error` with message matching `/cannot be called while the store is being initialized/` (extract a shared message constant or helper used by both, e.g. `INIT_GUARD_MESSAGE`).

- [x] **Step 1: Write the failing test**

```ts
test("set() with an object partial during initialization throws the guard error, not TypeError", () => {
  let caught: unknown;
  try {
    createStore<{ x: number }>()((set) => { set({ x: 1 }); return { x: 0 }; });
  } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toBeInstanceOf(TypeError);
  expect((caught as Error).message).toMatch(/being initialized/);
});
```

- [x] **Step 2: Run test to verify it fails**

Run: `bun test tests/store/createStore.test.ts`
Expected: FAILS (catches a `TypeError` from `hasOwnProperty.call(undefined, …)`).

- [x] **Step 3: Implement**

At the top of `set`'s validation (before the updater is invoked and before any `store` access), add the same `if (!store) throw new Error(INIT_GUARD_MESSAGE)` guard used by `getState`; define the message once and reuse in both places. Note the function-updater form already reaches the guard via `getState()` — keep that path working.

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/store/createStore.test.ts`, then `bun test`
Expected: all pass.

- [x] **Step 5: Commit**

```bash
git add src/store/createStore.ts tests/store/createStore.test.ts
git commit -m "fix(store): guard set() during initialization with the intended error"
```

---

### Task 12: Guard `Signal` custom `equals` like `Computed` does

**Files:**
- Modify: `src/core/signal.ts` (setter, line ~159)
- Test: `tests/core/signal.test.ts`

**Pinned decision:** mirror `Computed` (`src/core/computed.ts:66-71`, comment: "A broken equality function must not break the graph"): if the custom `equals` throws, treat the values as not equal and proceed with the write (the kernel's `Object.is` check still applies). This also covers `asyncComputed`'s `equals` option, which forwards into `Signal`.

- [x] **Step 1: Write the failing test**

```ts
test("throwing custom equals does not escape the setter; write proceeds", () => {
  const s = signal(0, () => { throw new Error("equals boom"); });
  expect(() => { s.value = 1; }).not.toThrow();
  expect(s.peek()).toBe(1);
});
```

- [x] **Step 2: Run test to verify it fails**

Run: `bun test tests/core/signal.test.ts`
Expected: FAILS (`equals boom` propagates, value stays 0).

- [x] **Step 3: Implement**

Wrap the `this._equals?.(this.peek(), newValue)` call in a small helper/`try-catch` returning `false` on throw, with a comment referencing the computed precedent. Keep it outside the hot kernel path (only when `_equals` is set, as today).

- [x] **Step 4: Run tests to verify they pass**

Run: `bun test tests/core/signal.test.ts`, then `bun test`
Expected: all pass.

- [x] **Step 5: Commit**

```bash
git add src/core/signal.ts tests/core/signal.test.ts
git commit -m "fix(signal): contain throwing custom equals like computed does"
```

---

### Task 13: Final verification sweep

**Files:** none modified unless a check below fails (then fix forward in the owning task's commit style and note it).

- [x] **Step 1: Full test suite and types**

Run: `bun test && bun run test:types`
Expected: all tests pass (487 baseline + 19 new), `tsc` clean.

- [x] **Step 2: Build and package checks**

Run: `bun run build && bun run test:types:package && bun run test:dist && bun run test:build && bun run test:cross-entry && bun run test:size`
Expected: all pass. If `test:size` fails, inspect the diff: only update `size-baseline.json` (`bun run size:update`) if the increase is small and attributable to these fixes (expected: a few bytes in core/store entries from Tasks 4/6); otherwise stop and report.

- [x] **Step 3: Examples still typecheck**

Run: `bun run examples:typecheck`
Expected: clean.

- [x] **Step 4: Review the branch**

Run: `git log --oneline -13 && git diff --stat HEAD~12` (adjust range to your commit count)
Expected: one conventional commit per task, changes confined to the File Structure list, no stray/repro files.

- [x] **Step 5: Report**

Summarize per task: test added, baseline failure observed, fix applied, suite result. Call out the two deliberate semantic decisions for maintainer review: Task 10 (non-plain objects are identity-only in `deepEqual`) and Task 12 (throwing `equals` treated as "not equal").
