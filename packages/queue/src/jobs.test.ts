import { describe, expect, it } from "vitest";
import { reviewJobId, reviewJobSchema } from "./jobs";
import { MemoryDeliveryDedupe, MemoryLatestHeadRegistry } from "./state";

describe("job ids", () => {
  it("are deterministic per PR head and contain no colon (BullMQ rule)", () => {
    const id = reviewJobId({ owner: "Acme", repo: "Web", number: 7, headSha: "ABC123" });
    expect(id).toBe("acme/web#7@abc123");
    expect(id).not.toContain(":");
    expect(reviewJobId({ owner: "acme", repo: "web", number: 7, headSha: "abc123" })).toBe(id);
  });

  it("supports a suffix for manual re-runs of the same commit", () => {
    expect(reviewJobId({ owner: "a", repo: "b", number: 1, headSha: "s" }, "cmd42")).toBe("a/b#1@s~cmd42");
  });

  it("applies payload defaults", () => {
    const job = reviewJobSchema.parse({
      installationId: 1,
      owner: "a",
      repo: "b",
      number: 1,
      headSha: "s",
      trigger: "opened",
    });
    expect(job.mode).toBe("auto");
    expect(job.summaryOnly).toBe(false);
  });
});

describe("delivery dedupe", () => {
  it("only accepts a delivery id once", async () => {
    const d = new MemoryDeliveryDedupe();
    expect(await d.firstSeen("x")).toBe(true);
    expect(await d.firstSeen("x")).toBe(false);
    expect(await d.firstSeen("y")).toBe(true);
  });
});

describe("latest head registry", () => {
  it("tracks the newest sha per PR", async () => {
    const r = new MemoryLatestHeadRegistry();
    await r.setLatest("a/b#1", "s1");
    await r.setLatest("a/b#1", "s2");
    expect(await r.getLatest("a/b#1")).toBe("s2");
    expect(await r.getLatest("a/b#2")).toBeNull();
  });
});
