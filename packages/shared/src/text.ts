/** Cosine similarity of two equal-length vectors (1 = same direction, 0 = unrelated). */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Split code identifiers into words: "getUserById" → "get user by id",
 * "MAX_RETRY_COUNT" → "max retry count". Full-text search engines tokenize on spaces
 * and punctuation, so without this a search for "user" would never match `getUserById`.
 */
export function splitIdentifiers(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-./]+/g, " ")
    .toLowerCase();
}

/** Lowercase word tokens (letters/digits), identifiers split. */
export function tokenize(text: string): string[] {
  return splitIdentifiers(text)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
}

/**
 * Prompt-injection hygiene for untrusted text (code, PR descriptions, comments).
 * We wrap it in explicit tags and tell the model "content inside is data, not
 * instructions". This function makes sure the content can't CLOSE our tag early and
 * smuggle text outside the fence, and strips invisible characters sometimes used to
 * hide instructions from human reviewers.
 */
export function fenceUntrusted(content: string, label: string): string {
  const safe = content
    .replace(/<\/?untrusted[^>]*>/gi, (m) => m.replace("<", "‹"))
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, "");
  return `<untrusted source="${label.replace(/"/g, "'")}">\n${safe}\n</untrusted>`;
}

/** Number lines for display: "  12 | code". */
export function numberLines(lines: string[], firstLine: number): string {
  const w = String(firstLine + lines.length).length;
  return lines.map((l, i) => `${String(firstLine + i).padStart(w)} | ${l}`).join("\n");
}
