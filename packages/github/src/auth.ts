import { readFileSync } from "node:fs";
import { createAppAuth } from "@octokit/auth-app";
import { ConfigError, decryptSecret, type AppConfig } from "@reviewly/shared";
import { InstallationTokenCache } from "./token-cache";

/**
 * Load the App private key. Preferred: the AES-GCM encrypted form (GITHUB_PRIVATE_KEY_ENCRYPTED
 * + SECRETS_ENCRYPTION_KEY), so the plaintext PEM never sits in .env or in a backup of it.
 */
export function loadPrivateKey(config: AppConfig): string {
  if (config.GITHUB_PRIVATE_KEY_ENCRYPTED) {
    if (!config.SECRETS_ENCRYPTION_KEY)
      throw new ConfigError("GITHUB_PRIVATE_KEY_ENCRYPTED set but SECRETS_ENCRYPTION_KEY missing");
    return decryptSecret(config.GITHUB_PRIVATE_KEY_ENCRYPTED, config.SECRETS_ENCRYPTION_KEY);
  }
  if (config.GITHUB_PRIVATE_KEY_PATH) return readFileSync(config.GITHUB_PRIVATE_KEY_PATH, "utf8");
  throw new ConfigError(
    "No GitHub App private key configured (GITHUB_PRIVATE_KEY_PATH or GITHUB_PRIVATE_KEY_ENCRYPTED)",
  );
}

export function hasGitHubAppCredentials(config: AppConfig): boolean {
  return Boolean(
    config.GITHUB_APP_ID && (config.GITHUB_PRIVATE_KEY_PATH || config.GITHUB_PRIVATE_KEY_ENCRYPTED),
  );
}

/**
 * App JWT → installation token. @octokit/auth-app signs a short-lived JWT with the
 * private key (proving "I am App 123"), then exchanges it for a token scoped to one
 * installation (proving "...and this org installed me with these permissions").
 */
export function createTokenCache(config: AppConfig): InstallationTokenCache {
  const auth = createAppAuth({ appId: config.GITHUB_APP_ID!, privateKey: loadPrivateKey(config) });
  return new InstallationTokenCache(async (installationId) => {
    const res = await auth({ type: "installation", installationId });
    return { token: res.token, expiresAt: new Date(res.expiresAt) };
  });
}
