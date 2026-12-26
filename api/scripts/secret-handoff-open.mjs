#!/usr/bin/env node
// The recipient's half of a secret hand-off. Runs on the machine that receives
// the secret, never on the Cobblr server. Needs Node 20+ and `npm install jose`.
//
//   node secret-handoff-open.mjs keygen <private-key-file>
//       makes a key pair, keeps the private half in that file (mode 600) and
//       prints the public key to paste under Configuration, Secret hand-off.
//
//   node secret-handoff-open.mjs open <private-key-file> <folder>  < encrypted.txt
//       writes each secret to its own file in <folder> (mode 600) and prints
//       the file names. A value is never printed.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compactDecrypt, exportJWK, generateKeyPair, importJWK } from "jose";

const ALG = "ECDH-ES+A256KW";
const [command, keyFile, folder] = process.argv.slice(2);

function stop(message) {
  console.error(message);
  process.exit(1);
}

if (command === "keygen" && keyFile) {
  const { privateKey } = await generateKeyPair(ALG, { crv: "X25519", extractable: true });
  const jwk = await exportJWK(privateKey);
  try {
    writeFileSync(keyFile, `${JSON.stringify(jwk)}\n`, { flag: "wx", mode: 0o600 });
  } catch (err) {
    stop(err.code === "EEXIST" ? `${keyFile} already exists. It was not overwritten.` : `Could not write ${keyFile}.`);
  }
  console.log(jwk.x);
} else if (command === "open" && keyFile && folder) {
  let opened;
  try {
    const key = await importJWK(JSON.parse(readFileSync(keyFile, "utf8")), ALG);
    const { plaintext } = await compactDecrypt(readFileSync(0, "utf8").trim(), key, {
      keyManagementAlgorithms: [ALG],
      contentEncryptionAlgorithms: ["A256GCM"],
    });
    opened = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    stop("That could not be opened with this private key.");
  }
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "").slice(0, 60) || "secret";
  const used = new Set();
  for (const secret of opened.secrets ?? []) {
    let name = `${safe(secret.thing)}.${safe(secret.field)}`;
    for (let n = 2; used.has(name); n++) name = `${safe(secret.thing)}.${safe(secret.field)}.${n}`;
    used.add(name);
    const file = join(folder, name);
    writeFileSync(file, secret.value, { mode: 0o600 });
    chmodSync(file, 0o600);
    console.log(file);
  }
} else {
  stop("usage: secret-handoff-open.mjs keygen <private-key-file> | open <private-key-file> <folder>  < encrypted.txt");
}
