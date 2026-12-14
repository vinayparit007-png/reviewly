import type { NewChunk, NewSymbol } from "@reviewly/db";
import { splitIdentifiers } from "@reviewly/shared";

/**
 * Chunk a file BY SYMBOL rather than by fixed 50-line windows.
 *
 * Fixed windows cut functions in half: a search hit then shows the bottom of one
 * function and the top of the next, and the embedding mixes two unrelated meanings.
 * A symbol chunk is one coherent unit — exactly what a reviewer wants to see.
 *
 * Rules: each function/method/interface/type is a chunk; a class is a chunk only if it
 * has no method chunks (otherwise its methods cover it); very long symbols are split;
 * leftover top-level code (imports, constants, scripts) is chunked in small windows.
 */
const MAX_CHUNK_LINES = 150;
const WINDOW = 60;

export function chunkFile(
  path: string,
  content: string,
  symbols: NewSymbol[],
): Omit<NewChunk, "embedding">[] {
  const lines = content.split("\n");
  const chunks: Omit<NewChunk, "embedding">[] = [];
  const covered = new Uint8Array(lines.length + 2);
  const classesWithMethods = new Set(
    symbols.filter((s) => s.kind === "method" && s.parent).map((s) => s.parent),
  );

  const emit = (name: string | null, start: number, end: number) => {
    for (let a = start; a <= end; a += MAX_CHUNK_LINES) {
      const b = Math.min(end, a + MAX_CHUNK_LINES - 1);
      const body = lines.slice(a - 1, b).join("\n");
      if (!body.trim()) continue;
      // The header gives the embedding model (and the reader) the "where" for free.
      const header = `// ${path}${name ? ` — ${name}` : ""} (lines ${a}-${b})`;
      chunks.push({
        symbolName: name,
        startLine: a,
        endLine: b,
        content: `${header}\n${body}`,
        searchText: `${splitIdentifiers(path)} ${name ? splitIdentifiers(name) : ""} ${splitIdentifiers(body)}`,
      });
      for (let i = a; i <= b; i++) covered[i] = 1;
    }
  };

  for (const s of symbols) {
    if (s.kind === "class" && classesWithMethods.has(s.name)) continue;
    // Nested functions are already inside their parent's chunk.
    const nestedInFunction = symbols.some(
      (o) =>
        o !== s &&
        o.kind !== "class" &&
        o.startLine <= s.startLine &&
        s.endLine <= o.endLine &&
        o.endLine - o.startLine > s.endLine - s.startLine,
    );
    if (nestedInFunction) continue;
    emit(s.parent ? `${s.parent}.${s.name}` : s.name, s.startLine, s.endLine);
  }

  // Leftover module-level code.
  let start = -1;
  for (let i = 1; i <= lines.length + 1; i++) {
    const free = i <= lines.length && !covered[i];
    if (free && start < 0) start = i;
    if ((!free || i - start >= WINDOW) && start > 0) {
      emit(null, start, i - 1);
      start = free ? i : -1;
    }
  }
  return chunks;
}
