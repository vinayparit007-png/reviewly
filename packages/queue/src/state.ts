import type { Redis } from "ioredis";

/**
 * Small pieces of shared state that must be visible to BOTH the api and every worker
 * process, so they live in Redis rather than in memory.
 */

/** Remembers the newest head SHA seen per PR. Any job for an older SHA is stale. */
export interface LatestHeadRegistry {
  setLatest(prKey: string, sha: string): Promise<void>;
  getLatest(prKey: string): Promise<string | null>;
}

/** Records webhook delivery ids so a redelivered webhook is ignored. */
export interface DeliveryDedupe {
  /** true the first time an id is seen, false afterwards. */
  firstSeen(deliveryId: string): Promise<boolean>;
}

const DELIVERY_TTL_SECONDS = 7 * 24 * 3600; // GitHub only lets you redeliver recent events

export class RedisLatestHeadRegistry implements LatestHeadRegistry {
  constructor(private readonly redis: Redis) {}
  async setLatest(prKey: string, sha: string) {
    await this.redis.set(`reviewly:latest:${prKey}`, sha, "EX", 30 * 24 * 3600);
  }
  getLatest(prKey: string) {
    return this.redis.get(`reviewly:latest:${prKey}`);
  }
}

export class RedisDeliveryDedupe implements DeliveryDedupe {
  constructor(private readonly redis: Redis) {}
  async firstSeen(deliveryId: string) {
    // SET NX is atomic: two api replicas receiving the same delivery can't both win.
    const res = await this.redis.set(
      `reviewly:delivery:${deliveryId}`,
      "1",
      "EX",
      DELIVERY_TTL_SECONDS,
      "NX",
    );
    return res === "OK";
  }
}

export class MemoryLatestHeadRegistry implements LatestHeadRegistry {
  private map = new Map<string, string>();
  async setLatest(prKey: string, sha: string) {
    this.map.set(prKey, sha);
  }
  async getLatest(prKey: string) {
    return this.map.get(prKey) ?? null;
  }
}

export class MemoryDeliveryDedupe implements DeliveryDedupe {
  private seen = new Set<string>();
  async firstSeen(id: string) {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    return true;
  }
}
