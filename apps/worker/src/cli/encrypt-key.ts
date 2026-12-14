/**
 * pnpm encrypt-key <path-to-github-app.pem>
 *
 * Encrypts the GitHub App private key with SECRETS_ENCRYPTION_KEY (AES-256-GCM) so the
 * .pem file never has to sit on the server's disk: put the output in
 * GITHUB_PRIVATE_KEY_ENCRYPTED and delete the file. Prints a fresh key if none is set.
 */
import { readFile } from "node:fs/promises";
import { encryptSecret, generateKeyHex, getConfig } from "@reviewly/shared";
import { die, resolveUserPath } from "./common";

const file = process.argv[2] ?? die("usage: pnpm encrypt-key <path-to-private-key.pem>");
const config = getConfig();
let key = config.SECRETS_ENCRYPTION_KEY;
if (!key) {
  key = generateKeyHex();
  console.log(
    `No SECRETS_ENCRYPTION_KEY set. Generated one — add this line to .env (and keep it secret):\n\nSECRETS_ENCRYPTION_KEY=${key}\n`,
  );
}
const pem = await readFile(resolveUserPath(file), "utf8");
if (!pem.includes("PRIVATE KEY")) die("that file does not look like a PEM private key");
console.log(
  `Add this line to .env, then you can delete the .pem file:\n\nGITHUB_PRIVATE_KEY_ENCRYPTED=${encryptSecret(pem, key)}\n`,
);
