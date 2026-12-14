import { sign, verify } from "@octokit/webhooks-methods";
import { describe, expect, it, vi } from "vitest";
import { signWebhookBody, verifyWebhookSignature } from "./signature";
import { InstallationTokenCache } from "./token-cache";

const SECRET = "test-secret";
const BODY = Buffer.from(JSON.stringify({ action: "opened", number: 1 }));

describe("verifyWebhookSignature", () => {
  it("accepts a correct signature", () => {
    expect(verifyWebhookSignature(SECRET, BODY, signWebhookBody(SECRET, BODY))).toBe(true);
  });

  it("agrees with @octokit/webhooks-methods", async () => {
    const octoSig = await sign(SECRET, BODY.toString("utf8"));
    expect(verifyWebhookSignature(SECRET, BODY, octoSig)).toBe(true);
    expect(await verify(SECRET, BODY.toString("utf8"), signWebhookBody(SECRET, BODY))).toBe(true);
  });

  it("rejects a wrong secret", () => {
    expect(verifyWebhookSignature(SECRET, BODY, signWebhookBody("other", BODY))).toBe(false);
  });

  it("rejects a tampered body", () => {
    const sig = signWebhookBody(SECRET, BODY);
    expect(
      verifyWebhookSignature(SECRET, Buffer.from(BODY.toString().replace("opened", "closed")), sig),
    ).toBe(false);
  });

  it("rejects re-serialized JSON (why we hash raw bytes)", () => {
    const raw = Buffer.from('{"a": 1,  "b":2}');
    const sig = signWebhookBody(SECRET, raw);
    const reserialized = Buffer.from(JSON.stringify(JSON.parse(raw.toString())));
    expect(verifyWebhookSignature(SECRET, reserialized, sig)).toBe(false);
  });

  it("rejects missing, malformed and wrong-length headers", () => {
    expect(verifyWebhookSignature(SECRET, BODY, undefined)).toBe(false);
    expect(verifyWebhookSignature(SECRET, BODY, "sha1=abc")).toBe(false);
    expect(verifyWebhookSignature(SECRET, BODY, "sha256=abc")).toBe(false);
    expect(verifyWebhookSignature("", BODY, signWebhookBody("", BODY))).toBe(false);
  });
});

describe("InstallationTokenCache", () => {
  it("reuses a token until it is close to expiry, then refreshes", async () => {
    let now = 0;
    let n = 0;
    const mint = vi.fn(async () => ({ token: `t${++n}`, expiresAt: new Date(now + 60 * 60_000) }));
    const cache = new InstallationTokenCache(mint, 5 * 60_000, () => now);
    expect(await cache.get(1)).toBe("t1");
    now += 50 * 60_000; // 10 min left > 5 min margin
    expect(await cache.get(1)).toBe("t1");
    now += 6 * 60_000; // 4 min left < margin → refresh
    expect(await cache.get(1)).toBe("t2");
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it("single-flights concurrent mints per installation", async () => {
    const mint = vi.fn(async () => ({ token: "t", expiresAt: new Date(Date.now() + 3_600_000) }));
    const cache = new InstallationTokenCache(mint);
    await Promise.all([cache.get(1), cache.get(1), cache.get(1), cache.get(2)]);
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it("invalidate forces a new token", async () => {
    let n = 0;
    const cache = new InstallationTokenCache(async () => ({
      token: `t${++n}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    }));
    await cache.get(1);
    cache.invalidate(1);
    expect(await cache.get(1)).toBe("t2");
  });
});
