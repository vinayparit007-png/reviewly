import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verify GitHub's `X-Hub-Signature-256: sha256=<hex>` header.
 *
 * Two details matter:
 * 1. HMAC the RAW request bytes. If we parsed JSON first and re-serialized it, any
 *    difference in whitespace, key order or unicode escaping would change the bytes,
 *    and a valid request would fail (or worse, we'd be verifying something other than
 *    what was sent).
 * 2. Compare in CONSTANT time. A normal `===` returns as soon as one character
 *    differs, so response timing leaks how many leading characters an attacker got
 *    right; timingSafeEqual always compares every byte.
 *
 * (@octokit/webhooks-methods `verify()` implements the same algorithm on strings; the
 * tests check that our Buffer-based version agrees with it.)
 */
export function verifyWebhookSignature(
  secret: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected = Buffer.from(
    `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
    "utf8",
  );
  const received = Buffer.from(signatureHeader, "utf8");
  // timingSafeEqual throws on different lengths; the length itself is not secret.
  if (expected.length !== received.length) return false;
  return timingSafeEqual(expected, received);
}

export function signWebhookBody(secret: string, rawBody: Buffer | string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}
