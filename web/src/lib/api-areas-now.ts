// The api client's lazy areas, when they are already in (lib/lazy-api.ts).
// In the app they never are: they arrive as their own chunk. Unit tests are
// served api-areas-now.in-tests.ts in this file's place
// (web/api-in-tests.mjs), so a test can spy on any method of `api`,
// or spread it into a mock, without knowing which chunk the method is in. A
// test of the chunk's wait itself mocks that file's `areasNow` back to null.
export const areasNow: object | null = null;
