import { z } from "zod";

/**
 * Schema for `.reviewly.yaml`. Every field has a default so an empty or missing file
 * is a valid config. We read it from the BASE branch, not the PR head: otherwise a PR
 * could add `ignore_paths: ["**"]` and silence its own review.
 */
export const pathInstructionSchema = z.object({
  path: z.string().min(1),
  instructions: z.string().min(1).max(2000),
});

export const repoConfigSchema = z
  .object({
    /** chill = only meaningful issues inline; assertive = also style/nits inline. */
    profile: z.enum(["chill", "assertive"]).default("chill"),
    max_comments: z.number().int().min(0).max(50).default(15),
    ignore_paths: z.array(z.string()).default([]),
    path_instructions: z.array(pathInstructionSchema).default([]),
    auto_review: z
      .object({
        enabled: z.boolean().default(true),
        drafts: z.boolean().default(false),
        /** Only auto-review PRs targeting these branches (empty = any). */
        base_branches: z.array(z.string()).default([]),
      })
      .default({ enabled: true, drafts: false, base_branches: [] }),
    tools: z
      .object({
        eslint: z.boolean().default(true),
        // Off by default: useful type-checking needs `npm install`, i.e. running untrusted install scripts (docs/DECISIONS.md #25).
        tsc: z.boolean().default(false),
        ruff: z.boolean().default(true),
        semgrep: z.boolean().default(true),
      })
      .default({ eslint: true, tsc: false, ruff: true, semgrep: true }),
    /** Free-form repo-wide guidance appended to the review prompt (treated as data). */
    instructions: z.string().max(4000).default(""),
  })
  .strip();

export type RepoConfig = z.infer<typeof repoConfigSchema>;
export type PathInstruction = z.infer<typeof pathInstructionSchema>;

export const DEFAULT_REPO_CONFIG: RepoConfig = repoConfigSchema.parse({});
