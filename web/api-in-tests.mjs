// Under vitest the web's api client has every area in from the start
// (web/src/lib/api-areas-now.ts). Both configs a web test can run under take
// this: vitest.config.ts at the root and web/vite.config.ts.
import { fileURLToPath } from "node:url";

export const API_IN_TESTS = [
  { find: /^\.\/api-areas-now$/, replacement: fileURLToPath(new URL("./src/lib/api-areas-now.in-tests.ts", import.meta.url)) },
];
