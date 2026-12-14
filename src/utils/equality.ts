import type { EqualsFn } from "../types/index.js";

const tagOf = (value: unknown): string => Object.prototype.toString.call(value);

/**
 * Deep equality check whose structural comparisons are deliberately limited.
 *
 * - Structural types: plain objects (prototype `Object.prototype` or `null`)
 *   and arrays, compared by own enumerable string and symbol keys; `Date` by
 *   time; `RegExp` by source and flags; `Map` keys by identity with deep
 *   values; `Set` members by identity.
 * - `Error`s are equal iff `name` and `message` are equal.
 * - Every other object (class instances, Promises, weak collections, typed
 *   arrays, ...) is compared by identity only.
 * - NaN is equal to NaN, and `0` is equal to `-0` via the `===` fast path
 *   (deliberate, pinned behavior — `Object.is` alone would distinguish them).
 * - Cyclic structures are supported.
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  return equal(a, b, undefined);
}

function equal(
  a: unknown,
  b: unknown,
  seen: WeakMap<object, WeakSet<object>> | undefined
): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") {
    return a !== a && b !== b; // both NaN
  }
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  ) {
    return false;
  }

  const tag = tagOf(a);
  if (tag !== tagOf(b)) return false;

  // Track object pairs already being compared. A cyclic pair that is reached
  // again is structurally consistent with the earlier visit.
  let pairs = seen;
  if (pairs === undefined) pairs = new WeakMap();
  let against = pairs.get(a);
  if (against?.has(b)) return true;
  if (against === undefined) {
    against = new WeakSet();
    pairs.set(a, against);
  }
  against.add(b);

  switch (tag) {
    case "[object Date]":
      return Object.is((a as Date).getTime(), (b as Date).getTime());
    case "[object RegExp]":
      return String(a) === String(b);
    case "[object Map]": {
      const mapA = a as Map<unknown, unknown>;
      const mapB = b as Map<unknown, unknown>;
      if (mapA.size !== mapB.size) return false;
      for (const [key, value] of mapA) {
        if (!mapB.has(key) || !equal(value, mapB.get(key), pairs)) return false;
      }
      return true;
    }
    case "[object Set]": {
      const setA = a as Set<unknown>;
      const setB = b as Set<unknown>;
      if (setA.size !== setB.size) return false;
      for (const value of setA) {
        if (!setB.has(value)) return false;
      }
      return true;
    }
    case "[object Error]":
      return (
        (a as Error).name === (b as Error).name &&
        (a as Error).message === (b as Error).message
      );
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!equal(a[i], b[i], pairs)) return false;
    }
    return equalOwnSymbols(a, b, pairs);
  }

  // Only plain objects are compared structurally. Class instances, Promises,
  // weak collections, typed arrays and the like are identity-only; the
  // `a === b` fast path above already handled identical references.
  const prototypeA = Object.getPrototypeOf(a);
  if (prototypeA !== Object.prototype && prototypeA !== null) return false;
  const prototypeB = Object.getPrototypeOf(b);
  if (prototypeB !== Object.prototype && prototypeB !== null) return false;

  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  if (aKeys.length !== Object.keys(bRecord).length) return false;
  for (const key of aKeys) {
    if (
      !Object.prototype.hasOwnProperty.call(bRecord, key) ||
      !equal(aRecord[key], bRecord[key], pairs)
    ) {
      return false;
    }
  }
  return equalOwnSymbols(a, b, pairs);
}

function enumerableSymbols(value: object): symbol[] {
  return Object.getOwnPropertySymbols(value).filter((symbol) =>
    Object.prototype.propertyIsEnumerable.call(value, symbol)
  );
}

function equalOwnSymbols(
  a: object,
  b: object,
  pairs: WeakMap<object, WeakSet<object>>
): boolean {
  const aSymbols = enumerableSymbols(a);
  const bSymbols = enumerableSymbols(b);
  if (aSymbols.length !== bSymbols.length) return false;
  for (const symbol of aSymbols) {
    if (
      !Object.prototype.propertyIsEnumerable.call(b, symbol) ||
      !equal(
        (a as Record<symbol, unknown>)[symbol],
        (b as Record<symbol, unknown>)[symbol],
        pairs
      )
    ) {
      return false;
    }
  }
  return true;
}

export const defaultEquals: EqualsFn<unknown> = Object.is;
