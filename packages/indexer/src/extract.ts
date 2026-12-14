import type { NewEdge, NewSymbol } from "@reviewly/db";
import { languageForPath, type LanguageSpec } from "./languages";
import { parseSource, type SyntaxNode } from "./parser";

/**
 * Walk the syntax tree (AST) and pull out:
 *  - symbols: functions, classes, methods, interfaces, types — with line ranges and signature
 *  - edges:   CALLS (who calls what), IMPORTS, DEFINED_IN (method → class), EXTENDS
 *
 * A regex can't do this reliably (strings, comments, nesting, arrow functions...). The
 * AST already knows exactly where each function starts and ends.
 */
export interface Extraction {
  symbols: NewSymbol[];
  edges: NewEdge[];
}

interface Ctx {
  src: string;
  symbols: NewSymbol[];
  edges: NewEdge[];
  /** Stack of indices into `symbols` for the enclosing function/class. */
  stack: number[];
  family: LanguageSpec["family"];
}

const line = (n: SyntaxNode) => n.startPosition.row + 1;
const endLine = (n: SyntaxNode) => n.endPosition.row + 1;

/** Header of a definition = text from its start up to its body, whitespace-collapsed. */
function signatureOf(node: SyntaxNode, src: string): string {
  const body = node.childForFieldName("body");
  const text = src.slice(node.startIndex, body ? body.startIndex : node.endIndex);
  return text.replace(/\s+/g, " ").trim().slice(0, 240);
}

function addSymbol(
  ctx: Ctx,
  node: SyntaxNode,
  name: string,
  kind: string,
  sigNode: SyntaxNode = node,
): number {
  const parentIdx = [...ctx.stack].reverse().find((i) => ctx.symbols[i]!.kind === "class");
  const parent = parentIdx === undefined ? null : ctx.symbols[parentIdx]!.name;
  ctx.symbols.push({
    name,
    kind,
    parent,
    startLine: line(node),
    endLine: endLine(node),
    signature: signatureOf(sigNode, ctx.src),
  });
  const idx = ctx.symbols.length - 1;
  if (parent && parentIdx !== undefined)
    ctx.edges.push({ kind: "DEFINED_IN", srcSymbolIndex: idx, line: line(node), dstName: parent });
  return idx;
}

/** Innermost enclosing function-like symbol, i.e. "who is making this call". */
const currentCaller = (ctx: Ctx) => {
  for (let i = ctx.stack.length - 1; i >= 0; i--) {
    const s = ctx.symbols[ctx.stack[i]!]!;
    if (s.kind !== "class") return ctx.stack[i]!;
  }
  return null;
};

function calleeName(fn: SyntaxNode | null): string | null {
  if (!fn) return null;
  switch (fn.type) {
    case "identifier":
      return fn.text;
    case "member_expression": // obj.method()
      return fn.childForFieldName("property")?.text ?? null;
    case "attribute": // python obj.method()
      return fn.childForFieldName("attribute")?.text ?? null;
    default:
      return null;
  }
}

function visitJs(node: SyntaxNode, ctx: Ctx): void {
  let pushed: number | null = null;
  switch (node.type) {
    case "function_declaration":
    case "generator_function_declaration": {
      const name = node.childForFieldName("name")?.text;
      if (name) pushed = addSymbol(ctx, node, name, "function");
      break;
    }
    case "class_declaration":
    case "abstract_class_declaration": {
      const name = node.childForFieldName("name")?.text;
      if (name) {
        pushed = addSymbol(ctx, node, name, "class");
        const heritage = node.children.find((c) => c.type === "class_heritage");
        const ext = heritage?.descendantsOfType("extends_clause")[0];
        const base = ext?.childForFieldName("value") ?? ext?.namedChildren[0];
        if (base)
          ctx.edges.push({
            kind: "EXTENDS",
            srcSymbolIndex: pushed,
            line: line(node),
            dstName: base.text.split("<")[0]!,
          });
      }
      break;
    }
    case "method_definition": {
      const name = node.childForFieldName("name")?.text;
      if (name) pushed = addSymbol(ctx, node, name, "method");
      break;
    }
    case "interface_declaration":
    case "type_alias_declaration": {
      const name = node.childForFieldName("name")?.text;
      if (name) addSymbol(ctx, node, name, node.type === "interface_declaration" ? "interface" : "type");
      break;
    }
    case "variable_declarator": {
      // const handler = async (req) => { ... }  — the most common way to write functions in modern JS.
      const value = node.childForFieldName("value");
      const name = node.childForFieldName("name");
      if (
        name?.type === "identifier" &&
        value &&
        /^(arrow_function|function_expression|function)$/.test(value.type)
      ) {
        // Use the whole declaration for the range so the signature includes the name.
        const decl =
          node.parent?.type === "lexical_declaration" || node.parent?.type === "variable_declaration"
            ? node.parent
            : node;
        pushed = addSymbol(ctx, decl, name.text, "function", value);
        ctx.symbols[pushed]!.signature = `${name.text} = ${signatureOf(value, ctx.src)}`.slice(0, 240);
      }
      break;
    }
    case "call_expression": {
      const fn = node.childForFieldName("function");
      // require("x") is an import, not a call worth graphing.
      if (fn?.type === "identifier" && fn.text === "require") {
        const arg = node.childForFieldName("arguments")?.namedChildren[0];
        if (arg?.type === "string")
          ctx.edges.push({
            kind: "IMPORTS",
            srcSymbolIndex: null,
            line: line(node),
            dstName: arg.text.slice(1, -1),
          });
      } else {
        const name = calleeName(fn);
        if (name)
          ctx.edges.push({
            kind: "CALLS",
            srcSymbolIndex: currentCaller(ctx),
            line: line(node),
            dstName: name,
          });
      }
      break;
    }
    case "new_expression": {
      const ctor = node.childForFieldName("constructor");
      if (ctor?.type === "identifier")
        ctx.edges.push({
          kind: "CALLS",
          srcSymbolIndex: currentCaller(ctx),
          line: line(node),
          dstName: ctor.text,
        });
      break;
    }
    case "import_statement": {
      const source = node.childForFieldName("source");
      if (source)
        ctx.edges.push({
          kind: "IMPORTS",
          srcSymbolIndex: null,
          line: line(node),
          dstName: source.text.slice(1, -1),
        });
      break;
    }
  }
  if (pushed !== null) ctx.stack.push(pushed);
  for (const child of node.namedChildren) visitJs(child, ctx);
  if (pushed !== null) ctx.stack.pop();
}

function visitPython(node: SyntaxNode, ctx: Ctx): void {
  let pushed: number | null = null;
  switch (node.type) {
    case "function_definition": {
      const name = node.childForFieldName("name")?.text;
      const inClass = ctx.stack.length > 0 && ctx.symbols[ctx.stack[ctx.stack.length - 1]!]!.kind === "class";
      // Decorators belong to the function: include them in the range.
      const target = node.parent?.type === "decorated_definition" ? node.parent : node;
      if (name) pushed = addSymbol(ctx, target, name, inClass ? "method" : "function", node);
      break;
    }
    case "class_definition": {
      const name = node.childForFieldName("name")?.text;
      if (name) {
        const target = node.parent?.type === "decorated_definition" ? node.parent : node;
        pushed = addSymbol(ctx, target, name, "class", node);
        for (const base of node.childForFieldName("superclasses")?.namedChildren ?? []) {
          if (base.type === "identifier" || base.type === "attribute")
            ctx.edges.push({
              kind: "EXTENDS",
              srcSymbolIndex: pushed,
              line: line(node),
              dstName: base.text.split(".").pop()!,
            });
        }
      }
      break;
    }
    case "call": {
      const name = calleeName(node.childForFieldName("function"));
      if (name)
        ctx.edges.push({
          kind: "CALLS",
          srcSymbolIndex: currentCaller(ctx),
          line: line(node),
          dstName: name,
        });
      break;
    }
    case "import_statement":
    case "import_from_statement": {
      const mod = node.childForFieldName("module_name") ?? node.namedChildren[0];
      if (mod) ctx.edges.push({ kind: "IMPORTS", srcSymbolIndex: null, line: line(node), dstName: mod.text });
      break;
    }
  }
  if (pushed !== null) ctx.stack.push(pushed);
  for (const child of node.namedChildren) visitPython(child, ctx);
  if (pushed !== null) ctx.stack.pop();
}

export async function extractSymbols(path: string, source: string): Promise<Extraction> {
  const spec = languageForPath(path);
  if (!spec) return { symbols: [], edges: [] };
  const tree = await parseSource(spec, source);
  try {
    const ctx: Ctx = { src: source, symbols: [], edges: [], stack: [], family: spec.family };
    (spec.family === "python" ? visitPython : visitJs)(tree.rootNode, ctx);
    // Collapse repeated calls to the same name from the same caller: the graph needs
    // "A calls B", not every call site, and it keeps the edges table small.
    const seen = new Set<string>();
    ctx.edges = ctx.edges.filter((e) => {
      if (e.kind !== "CALLS") return true;
      const k = `${e.srcSymbolIndex}:${e.dstName}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return { symbols: ctx.symbols, edges: ctx.edges };
  } finally {
    tree.delete();
  }
}
