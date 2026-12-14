import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Encrypt secrets at rest (the GitHub App private key) with AES-256-GCM.
 *
 * Why GCM: it is authenticated encryption — decryption FAILS if the ciphertext was
 * tampered with, instead of silently producing garbage. The IV must be unique per
 * encryption (random 12 bytes); it is not secret, so we store it next to the ciphertext.
 * Format: v1.<iv b64>.<auth tag b64>.<ciphertext b64>
 */
function keyFromHex(hex: string): Buffer {
  const key = Buffer.from(hex, "hex");
  if (key.length !== 32) throw new Error("SECRETS_ENCRYPTION_KEY must be 32 bytes (64 hex characters)");
  return key;
}

export function encryptSecret(plaintext: string, keyHex: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFromHex(keyHex), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(
    ".",
  );
}

export function decryptSecret(payload: string, keyHex: string): string {
  const [version, iv, tag, ct] = payload.split(".");
  if (version !== "v1" || !iv || !tag || !ct) throw new Error("unrecognised encrypted secret format");
  const decipher = createDecipheriv("aes-256-gcm", keyFromHex(keyHex), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]).toString("utf8");
}

export const generateKeyHex = () => randomBytes(32).toString("hex");
