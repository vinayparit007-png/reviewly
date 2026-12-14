/**
 * Language registry. Adding a language = add an entry here + a node-type table in
 * extract.ts. tree-sitter-wasms ships prebuilt grammars for ~35 languages.
 */
export type LanguageId = "typescript" | "tsx" | "javascript" | "python";

export interface LanguageSpec {
  id: LanguageId;
  /** File name of the grammar inside tree-sitter-wasms/out (without .wasm). */
  grammar: string;
  family: "js" | "python";
}

const BY_EXT: Record<string, LanguageSpec> = {
  ".ts": { id: "typescript", grammar: "tree-sitter-typescript", family: "js" },
  ".mts": { id: "typescript", grammar: "tree-sitter-typescript", family: "js" },
  ".cts": { id: "typescript", grammar: "tree-sitter-typescript", family: "js" },
  ".tsx": { id: "tsx", grammar: "tree-sitter-tsx", family: "js" },
  ".js": { id: "javascript", grammar: "tree-sitter-javascript", family: "js" },
  ".jsx": { id: "javascript", grammar: "tree-sitter-javascript", family: "js" },
  ".mjs": { id: "javascript", grammar: "tree-sitter-javascript", family: "js" },
  ".cjs": { id: "javascript", grammar: "tree-sitter-javascript", family: "js" },
  ".py": { id: "python", grammar: "tree-sitter-python", family: "python" },
};

export function languageForPath(p: string): LanguageSpec | null {
  const dot = p.lastIndexOf(".");
  return dot < 0 ? null : (BY_EXT[p.slice(dot).toLowerCase()] ?? null);
}

/** Text source files we chunk for search even without a grammar (no symbols extracted). */
export const PLAIN_TEXT_SOURCE =
  /\.(go|rs|java|kt|rb|php|cs|cpp|cc|c|h|hpp|swift|scala|sql|sh|vue|svelte|md|yaml|yml|toml)$/i;
