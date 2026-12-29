// What the engine packages look like on the private registry (#6593). No network and no npm, so a test
// holds it; those are scripts/publish-packages.mjs's.
//
// A second app lives in its own private repository and consumes the engine as published, pinned packages
// (owner, 2026-10-14; docs/design-decisions/one-engine-two-products.md). The packages stay `"private": true`
// in core's workspace, and their exports point at `src` (.ts/.tsx): they are published as source, private
// only in core, every `workspace:*` dependency pinned to the exact version it ships beside.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join } from "node:path";
// The publish job installs no workspace (a checkout and node), so it installs this one scanner itself and
// names it in PUBLISH_TYPESCRIPT (.forgejo/workflows/publish-packages.yml); a workspace resolves its own.
// imports: typescript
const ts = (await import(process.env.PUBLISH_TYPESCRIPT || "typescript")).default;

/**
 * The packages to publish: the ones asked for and every workspace package they depend on, dependencies
 * first. `workspace` maps a package name to its manifest.
 * @param {string[]} roots package names
 * @param {Record<string, { dependencies?: Record<string, string>, peerDependencies?: Record<string, string> }>} workspace
 */
export function publishOrder(roots, workspace) {
  const out = [];
  const seen = new Set();
  const visit = (name, path) => {
    if (seen.has(name)) return;
    if (path.includes(name)) throw new Error(`a dependency cycle: ${[...path, name].join(" -> ")}`);
    const m = workspace[name];
    if (!m) throw new Error(`${name} is not a workspace package`);
    for (const [dep, spec] of Object.entries({ ...(m.dependencies ?? {}), ...(m.peerDependencies ?? {}) })) {
      if (String(spec).startsWith("workspace:")) visit(dep, [...path, name]);
    }
    seen.add(name);
    out.push(name);
  };
  for (const r of roots) visit(r, []);
  return out;
}

/**
 * The manifest a package ships with. `versions` maps every workspace package name to its version.
 * @param {Record<string, any>} manifest
 * @param {Record<string, string>} versions
 * @param {string} registry the registry's npm URL
 */
export function publishManifest(manifest, versions, registry) {
  const pin = (deps) => {
    if (!deps) return undefined;
    const out = {};
    for (const [name, spec] of Object.entries(deps)) {
      if (String(spec).startsWith("workspace:")) {
        if (!versions[name]) throw new Error(`${manifest.name} depends on ${name}, which is not a workspace package`);
        out[name] = versions[name];
      } else if (/^(?:[a-z][a-z+.-]*:|[\w.-]+\/)/i.test(String(spec)) && !String(spec).startsWith("npm:")) {
        // pnpm refuses a package whose own dependency comes from a URL, git or a folder, so it would install
        // nowhere: platform-contract 0.8.0 named a spreadsheet library that way and no new app could install (#9756).
        throw new Error(`${manifest.name} depends on ${name} from ${spec}, not from the registry, so nothing that installs ${manifest.name} could install it. Keep the dependency in a package that is not published`);
      } else out[name] = spec;
    }
    return out;
  };
  const { private: _private, devDependencies: _dev, scripts: _scripts, ...rest } = manifest;
  void _private, void _dev, void _scripts;
  // What ships is the package's own `files` (repo-guards ships identity/, bin/ and hooks/ beside src/), or its
  // src/ when it names none, and never a build: an entry point outside it (a module's `.` export and `main`
  // are its api's dist/) would resolve to nothing, so those are left out, and a package left with nothing
  // to import is refused.
  const ships = shippedPaths(manifest);
  const shipped = (t) => typeof t === "string" && ships.some((p) => { const n = t.replace(/^\.\//, ""); return n === p || n.startsWith(`${p}/`); });
  const shipsFrom = (target) => (typeof target === "string" ? shipped(target) : target && typeof target === "object" && Object.values(target).every(shipsFrom));
  for (const k of ["main", "types", "module"]) if (rest[k] !== undefined && !shipped(rest[k])) delete rest[k];
  if (rest.exports && typeof rest.exports === "object") {
    rest.exports = Object.fromEntries(Object.entries(rest.exports).filter(([, t]) => shipsFrom(t)));
    if (!Object.keys(rest.exports).length) throw new Error(`${manifest.name}: none of its exports point into what it ships (${ships.join(", ")}), so nothing it ships could be imported`);
  }
  if (rest.bin && typeof rest.bin === "object") rest.bin = Object.fromEntries(Object.entries(rest.bin).filter(([, t]) => shipped(t)));
  else if (typeof rest.bin === "string" && !shipped(rest.bin)) delete rest.bin;
  return {
    ...rest,
    dependencies: pin(manifest.dependencies),
    peerDependencies: pin(manifest.peerDependencies),
    // Never a test: a test imports core's own scripts (scripts/lib/load-factor.mjs), which a consumer of the
    // package does not have.
    files: [...ships, ...ships.filter((p) => !/\.\w+$/.test(p)).flatMap((d) => [`!${d}/**/*.test.ts`, `!${d}/**/*.test.tsx`, `!${d}/**/*.test.mjs`, `!${d}/**/__tests__`])],
    publishConfig: { registry },
  };
}

/** The paths a package ships, relative to its directory: its own `files` (negations aside), or src/. */
export function shippedPaths(manifest) {
  const own = Array.isArray(manifest.files) ? manifest.files.filter((f) => !String(f).startsWith("!")).map((f) => String(f).replace(/^\.\//, "").replace(/\/$/, "")) : [];
  return own.length ? own : ["src"];
}

/** The registry URL for an owner on this forge. */
export const registryUrl = (server, owner) => `${String(server).replace(/\/$/, "")}/api/packages/${owner}/npm/`;

/**
 * The packages a package's shipped source imports without declaring them (2026-10-15). Inside core every
 * package leans on what the root hoists, so platform-web 0.12.33 shipped importing react-markdown,
 * lucide-react and react-dom, and platform-contract 0.5.98 importing kysely, none declared: the second app's
 * build failed to resolve them. Each shipped file's imports, read with TypeScript's own scanner, must be
 * the package itself, relative, or a dependency or peer dependency of its manifest; a node builtin needs
 * @types/node declared.
 * @param {Array<{ path: string, text: string }>} files the source files that ship (tests excluded)
 * @param {{ name: string, dependencies?: Record<string, string>, peerDependencies?: Record<string, string> }} manifest
 * @param {(text: string) => string[]} [importsOf] a file's import specifiers
 * @returns {Record<string, string[]>} undeclared package name -> the files that import it
 */
export function undeclaredImports(files, manifest, importsOf = importSpecifiers) {
  const declared = new Set(Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.peerDependencies ?? {}) }));
  const out = {};
  for (const f of files) {
    for (const spec of importsOf(f.text)) {
      if (spec.startsWith(".") || spec.startsWith("/")) continue;
      const bare = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
      // TypeScript source ships, so a consumer typechecks it: a node builtin it names, even only in a type,
      // needs @types/node, which inside core arrives through hoisting and in a clean consumer is missing.
      // Plain JavaScript (repo-guards' .mjs) is not typechecked, and node provides its builtins at run time.
      const builtin = spec.startsWith("node:") || builtinModules.includes(bare);
      if (builtin && !/\.(ts|tsx|mts|cts)$/.test(f.path)) continue;
      const name = builtin ? "@types/node" : bare;
      if (name === manifest.name || declared.has(name)) continue;
      (out[name] ??= []).push(f.path);
    }
  }
  return out;
}

/** Every module specifier a source file names (imports, re-exports, dynamic imports), by TypeScript's scanner. */
export const importSpecifiers = (text) => ts.preProcessFile(text, true, true).importedFiles.map((f) => f.fileName);

/** The code files that ship from one directory: no tests (publishManifest's `files`). */
export function shippedFiles(dir, base = dir) {
  const out = [];
  for (const n of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, n.name);
    if (n.isDirectory()) {
      if (n.name !== "__tests__") out.push(...shippedFiles(p, base));
    } else if (/\.(ts|tsx|mts|mjs|js)$/.test(n.name) && !/\.test\.(tsx?|mjs)$/.test(n.name)) out.push({ path: p.slice(base.length + 1), text: readFileSync(p, "utf8") });
  }
  return out;
}

/** Every code file a package ships, across all of shippedPaths, with paths relative to the package. */
export function shippedSource(pkgDir, manifest) {
  return shippedPaths(manifest).flatMap((p) => {
    const at = join(pkgDir, p);
    if (!existsSync(at)) return [];
    if (statSync(at).isDirectory()) return shippedFiles(at).map((f) => ({ ...f, path: `${p}/${f.path}` }));
    return /\.(ts|tsx|mts|mjs|js)$/.test(p) ? [{ path: p, text: readFileSync(at, "utf8") }] : [];
  });
}

/** The @types package that carries a package's types: @types/express, @types/scope__name. */
export const typesPackageOf = (name) => `@types/${name.startsWith("@") ? name.slice(1).replace("/", "__") : name}`;

/**
 * The declared packages a package's TypeScript source imports that ship no types of their own and whose
 * @types package it does not declare (2026-10-15). A consumer typechecks the shipped source, so inventory
 * and builds importing express with only a devDependency on @types/express failed a clean app's tsc with
 * seventeen TS7016s, as the contract's node builtins had without @types/node. The @types package goes
 * beside its package: a peer's in peerDependencies (the consumer's copy, never a second one), a
 * dependency's in dependencies or peers. Only where the dependencies are installed (a test inside the
 * workspace): the publish job installs none to ask.
 * @param {Array<{ path: string, text: string }>} files
 * @param {{ name: string, dependencies?: Record<string, string>, peerDependencies?: Record<string, string> }} manifest
 * @param {(name: string) => boolean | null} shipsTypes whether an installed package carries its own types; null when not installed
 * @param {(text: string) => string[]} [importsOf]
 * @returns {Record<string, string[]>} missing @types package -> the files that need it
 */
export function untypedImports(files, manifest, shipsTypes, importsOf = importSpecifiers) {
  const deps = manifest.dependencies ?? {};
  const peers = manifest.peerDependencies ?? {};
  const out = {};
  for (const f of files) {
    if (!/\.(ts|tsx|mts|cts)$/.test(f.path)) continue;
    for (const spec of importsOf(f.text)) {
      if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) continue;
      const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
      if (name.startsWith("@types/") || name === manifest.name || !(name in deps || name in peers)) continue;
      if (shipsTypes(name) !== false) continue;
      const t = typesPackageOf(name);
      const ok = name in peers ? t in peers : t in deps || t in peers;
      if (!ok && !(out[t] ?? []).includes(f.path)) (out[t] ??= []).push(f.path);
    }
  }
  return out;
}

/** Whether a package installed for `fromDir` ships its own types: a types/typings field, a types condition in
 *  its exports, or an index.d.ts. null when it cannot be found from there. */
export function shipsOwnTypes(name, fromDir) {
  let dir = fromDir;
  for (;;) {
    const pj = join(dir, "node_modules", name, "package.json");
    if (existsSync(pj)) {
      const m = JSON.parse(readFileSync(pj, "utf8"));
      if (m.types || m.typings) return true;
      if (JSON.stringify(m.exports ?? {}).includes('"types"')) return true;
      // A .d.ts beside the entry TypeScript resolves (kysely: dist/esm/index.js and its index.d.ts, no field).
      const root = m.exports && typeof m.exports === "object" && !Array.isArray(m.exports) && Object.keys(m.exports).some((k) => k.startsWith(".")) ? m.exports["."] : m.exports;
      const entries = [m.main, m.module, ...(root ? JSON.stringify(root).match(/"\.\/[^"]+\.[cm]?js"/g) ?? [] : []).map((x) => x.slice(1, -1)), "index.js"].filter(Boolean);
      const pkg = join(dir, "node_modules", name);
      return entries.some((e) => [".d.ts", ".d.mts", ".d.cts"].some((d) => existsSync(join(pkg, String(e).replace(/\.[cm]?js$/, "") + d))));
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** shipsOwnTypes as the package at `pkgDir` resolves its imports. */
export const shippedOwnTypesFor = (pkgDir) => (name) => shipsOwnTypes(name, pkgDir);
