import { describe, expect, it } from "vitest";
import { instructionsForPath, isIgnoredPath, parseRepoConfig } from "./loader";

describe("parseRepoConfig", () => {
  it("returns defaults for an empty file", () => {
    const { config, warnings } = parseRepoConfig("");
    expect(config.profile).toBe("chill");
    expect(config.max_comments).toBe(15);
    expect(warnings).toEqual([]);
  });

  it("parses a full config", () => {
    const { config } = parseRepoConfig(`
profile: assertive
max_comments: 5
ignore_paths: ["dist/**", "**/*.snap"]
path_instructions:
  - path: "src/api/**"
    instructions: "Every handler must validate input with zod."
`);
    expect(config.profile).toBe("assertive");
    expect(config.max_comments).toBe(5);
    expect(isIgnoredPath("dist/app.js", config)).toBe(true);
    expect(isIgnoredPath("src/__snapshots__/a.snap", config)).toBe(true);
    expect(isIgnoredPath("src/app.ts", config)).toBe(false);
    expect(instructionsForPath("src/api/users.ts", config)).toHaveLength(1);
    expect(instructionsForPath("src/web/x.ts", config)).toHaveLength(0);
  });

  it("keeps valid keys when one key is invalid", () => {
    const { config, warnings } = parseRepoConfig("profile: loud\nmax_comments: 3\n");
    expect(config.profile).toBe("chill");
    expect(config.max_comments).toBe(3);
    expect(warnings[0]).toMatch(/profile/);
  });

  it("survives invalid YAML", () => {
    const { config, warnings } = parseRepoConfig("profile: [unclosed");
    expect(config.profile).toBe("chill");
    expect(warnings[0]).toMatch(/not valid YAML/);
  });
});
