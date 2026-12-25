// The api client's areas that the first screen does not draw, kept out of the
// chunks a first load waits for. Every method of such an area returns a
// promise, so a caller cannot tell the difference except by the chunk's wait
// the first time; main.tsx imports it at boot, in parallel with the app's
// own code, so a call made while the first screen draws finds it in.

/** The keys of `T` that are not a function returning a promise. A lazy area
 *  must have none (a path builder or a constant cannot wait for a chunk);
 *  api.ts asserts this with the compiler. */
export type NotAsync<T> = {
  [K in keyof T]: T[K] extends (...args: never[]) => Promise<unknown> ? never : K;
}[keyof T];

type Methods = Record<string, (...args: unknown[]) => unknown>;

export interface LazyOptions {
  /** Taken when a call is made and run once its chunk is in: throws when the call may no longer be sent (the page
   *  answers for another account by then). Without it a call asked by one person is sent as the next (#6970). */
  askedNow?: () => () => void;
  /** The areas, when they are already in (a test's api client): the object then has every method as its own. */
  now?: object | null;
}

/** `eager` plus every other property read as a method of `load()`'s object,
 *  called once its chunk is in. Returns the object. */
export function withLazyAreas<E extends object, L extends object>(eager: E, load: () => Promise<L>, opts: LazyOptions = {}): { api: E & L; warm: () => Promise<unknown> } {
  if (opts.now) Object.assign(eager, opts.now);
  let loaded: Promise<L> | null = null;
  let ready: L | null = null;
  const warm = () => {
    if (!loaded) {
      const p = load();
      loaded = p;
      p.then(
        (areas) => {
          ready = areas;
        },
        // A chunk that did not arrive is asked for again by the next call.
        () => {
          if (loaded === p) loaded = null;
        },
      );
    }
    return loaded;
  };
  const wrappers = new Map<string, unknown>();
  const api = new Proxy(eager, {
    get(target, prop, receiver) {
      // `then` is read when the object is awaited or returned from an async function.
      if (typeof prop !== "string" || prop in target || prop === "then" || prop === "toJSON") return Reflect.get(target, prop, receiver);
      let fn = wrappers.get(prop);
      if (!fn) {
        fn = async (...args: unknown[]) => {
          let area = ready as unknown as Methods | null;
          // With the chunk in, the method runs before this function first yields, as an eager one does.
          if (!area) {
            const stillAsked = opts.askedNow?.();
            area = (await warm()) as unknown as Methods;
            stillAsked?.();
          }
          const method = area[prop];
          if (typeof method !== "function") throw new TypeError(`api.${prop} is not a method of the api client`);
          return method(...args);
        };
        wrappers.set(prop, fn);
      }
      return fn;
    },
  }) as E & L;
  return { api, warm };
}
