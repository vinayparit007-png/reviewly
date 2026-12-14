/**
 * Installation access tokens are valid for ~1 hour. Minting one costs an API round trip
 * signed with the App's private key (a JWT), so we cache them per installation.
 *
 * - Refresh BEFORE expiry (default 5 min margin): a token that expires halfway through
 *   a 3-minute review would fail random calls at the end of the job.
 * - Single-flight: if ten jobs for the same installation start at once, they share ONE
 *   in-flight mint request instead of minting ten tokens.
 */
export interface MintedToken {
  token: string;
  expiresAt: Date;
}

export class InstallationTokenCache {
  private cache = new Map<number, MintedToken>();
  private inflight = new Map<number, Promise<MintedToken>>();

  constructor(
    private readonly mint: (installationId: number) => Promise<MintedToken>,
    private readonly refreshMarginMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  async get(installationId: number): Promise<string> {
    const cached = this.cache.get(installationId);
    if (cached && cached.expiresAt.getTime() - this.now() > this.refreshMarginMs) return cached.token;

    let pending = this.inflight.get(installationId);
    if (!pending) {
      pending = this.mint(installationId)
        .then((t) => {
          this.cache.set(installationId, t);
          return t;
        })
        .finally(() => this.inflight.delete(installationId));
      this.inflight.set(installationId, pending);
    }
    return (await pending).token;
  }

  /** Drop a token GitHub rejected (e.g. installation suspended or permissions changed). */
  invalidate(installationId: number) {
    this.cache.delete(installationId);
  }
}
