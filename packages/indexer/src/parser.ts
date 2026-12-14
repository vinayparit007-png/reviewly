import { createRequire } from "node:module";
import Parser from "web-tree-sitter";
import type { LanguageSpec } from "./languages";

/**
 * web-tree-sitter is the WebAssembly build of tree-sitter: no native compilation, so it
 * installs cleanly on Windows. (Pinned to 0.22.x because the prebuilt grammars in
 * tree-sitter-wasms are built for that ABI — see docs/DECISIONS.md.)
 */
const require = createRequire(import.meta.url);
let ready: Promise<void> | null = null;
const languages = new Map<string, Promise<Parser.Language>>();

async function loadLanguage(spec: LanguageSpec): Promise<Parser.Language> {
  if (!ready) ready = Parser.init();
  await ready;
  let lang = languages.get(spec.grammar);
  if (!lang) {
    lang = Parser.Language.load(require.resolve(`tree-sitter-wasms/out/${spec.grammar}.wasm`));
    languages.set(spec.grammar, lang);
  }
  return lang;
}

export async function parseSource(spec: LanguageSpec, source: string): Promise<Parser.Tree> {
  // init() must finish before the first Parser is constructed, so load the language first.
  const language = await loadLanguage(spec);
  const parser = new Parser();
  try {
    parser.setLanguage(language);
    return parser.parse(source);
  } finally {
    parser.delete(); // wasm memory is not garbage-collected; free it explicitly
  }
}

export type SyntaxNode = Parser.SyntaxNode;
