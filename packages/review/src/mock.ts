import type { ChatRequest, ChatResponse, ToolCall } from "./llm";
import { ScriptedTransport } from "./llm";
import type { Finding } from "./schemas";

/**
 * A deterministic, rule-based stand-in for the LLM so the WHOLE pipeline (agent loop,
 * tools, judge, posting, evals) runs offline with no API key.
 *
 * It is NOT a reviewer. It pattern-matches the rendered diff for a handful of classic
 * bugs and drives the real tool-calling protocol (find_references → submit_findings).
 * Eval numbers produced with it measure the plumbing and the filters — not model quality.
 * Run `pnpm eval` with OPENAI_API_KEY set for real numbers.
 */
interface DiffRow {
  path: string;
  type: "+" | "-" | " ";
  newLine: number | null;
  oldLine: number | null;
  text: string;
}

const ROW_RE = /^\s{0,5}(\d*) {1,6}(\d*) ([+\- ]) (.*)$/;

export function parseRenderedDiff(text: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let path = "";
  for (const line of text.split("\n")) {
    const f = /^File: (\S+)/.exec(line);
    if (f) {
      path = f[1]!;
      continue;
    }
    if (!path || line.startsWith("@@") || /^\s*NEW\s+OLD/.test(line)) continue;
    const m = ROW_RE.exec(line);
    if (!m) continue;
    rows.push({
      path,
      type: m[3] as DiffRow["type"],
      newLine: m[1] ? Number(m[1]) : null,
      oldLine: m[2] ? Number(m[2]) : null,
      text: m[4] ?? "",
    });
  }
  return rows;
}

interface Rule {
  re: RegExp;
  severity: Finding["severity"];
  category: Finding["category"];
  title: string;
  body: string;
  confidence: number;
  langs?: RegExp;
}

const ADDED_RULES: Rule[] = [
  {
    re: /\b(SELECT|INSERT INTO|UPDATE|DELETE FROM)\b[^;]*("\s*\+\s*\w|\$\{|%s"\s*%)|\bf"[^"]*\b(SELECT|INSERT INTO|UPDATE|DELETE FROM)\b[^"]*\{|\bf'[^']*\b(SELECT|INSERT INTO|UPDATE|DELETE FROM)\b[^']*\{/i,
    severity: "critical",
    category: "security",
    title: "SQL built by string concatenation (SQL injection)",
    body: "User-controlled values are concatenated into a SQL string. Use parameterised queries / placeholders instead.",
    confidence: 0.85,
  },
  {
    re: /\b(exec|execSync)\s*\(\s*`[^`]*\$\{|subprocess\.\w+\([^)]*shell\s*=\s*True|os\.system\(/,
    severity: "critical",
    category: "security",
    title: "Shell command built from interpolated input (command injection)",
    body: "The command string interpolates variables and is run through a shell. Pass arguments as an array (execFile / subprocess without shell=True).",
    confidence: 0.85,
  },
  {
    re: /(^|[^\w.])eval\s*\(/,
    severity: "major",
    category: "security",
    title: "Use of eval on dynamic input",
    body: "`eval` executes arbitrary code; if any part of the input is user-controlled this is remote code execution.",
    confidence: 0.8,
  },
  {
    re: /(password|passwd|secret|api_?key|access_?token)\s*[:=]\s*["'][^"'\s]{8,}["']/i,
    severity: "major",
    category: "security",
    title: "Hard-coded credential",
    body: "A secret appears to be committed in source. Load it from configuration or a secret manager and rotate it.",
    confidence: 0.8,
  },
  {
    re: /(<=|>=)\s*[\w.]+\.length\b|\brange\(\s*len\([^)]*\)\s*\+\s*1\s*\)/,
    severity: "major",
    category: "bug",
    title: "Possible off-by-one when iterating",
    body: "Using `<=` against `.length` (or `len(x) + 1`) reads one element past the end of the collection.",
    confidence: 0.75,
  },
  {
    re: /catch\s*(\([^)]*\))?\s*\{\s*\}|except[^:]*:\s*pass\b/,
    severity: "minor",
    category: "maintainability",
    title: "Error silently swallowed",
    body: "The exception is caught and ignored, which hides failures. Log it or rethrow.",
    confidence: 0.7,
  },
  {
    re: /[^=!<>]==[^=]/,
    severity: "minor",
    category: "bug",
    title: "Loose equality (==) can coerce types",
    body: "`==` performs type coercion (e.g. `0 == ''` is true). Use `===`.",
    confidence: 0.62,
    langs: /\.(js|jsx|ts|tsx|mjs|cjs)$/,
  },
  {
    re: /\bconsole\.log\(/,
    severity: "nit",
    category: "style",
    title: "Leftover console.log",
    body: "Debug logging left in the change; use the project logger or remove it.",
    confidence: 0.6,
    langs: /\.(js|jsx|ts|tsx)$/,
  },
];

const GUARD_RE =
  /(if\s*\(\s*!\s*[\w.]+\s*\)|if\s+not\s+\w+|[!=]==?\s*(null|undefined|None)|\bis None\b|\?\.)/;
const SIG_RE =
  /(?:function\s+(\w+)\s*\(([^)]*)\)|def\s+(\w+)\s*\(([^)]*)\)|^\s*(?:async\s+)?(\w+)\s*\(([^)]*)\)\s*[:{])/;

const paramCount = (s: string) =>
  s.trim() ? s.split(",").filter((p) => p.trim() && !/^\s*self\s*$/.test(p)).length : 0;

function finding(row: DiffRow, rule: Omit<Rule, "re" | "langs">, evidence: string[] = []): Finding {
  return {
    path: row.path,
    line: row.newLine!,
    start_line: null,
    side: "RIGHT",
    severity: rule.severity,
    category: rule.category,
    title: rule.title,
    body: rule.body,
    suggestion: null,
    evidence: [`${row.path}:${row.newLine}`, ...evidence],
    confidence: rule.confidence,
  };
}

/** Rule-based "review" of a rendered diff. Exported for unit tests. */
export function heuristicFindings(rows: DiffRow[], references: Map<string, string[]> = new Map()): Finding[] {
  const out: Finding[] = [];
  for (const [i, row] of rows.entries()) {
    if (row.type === "+" && row.newLine) {
      for (const r of ADDED_RULES)
        if (r.re.test(row.text) && (!r.langs || r.langs.test(row.path))) out.push(finding(row, r));
    }
    // A deleted null/undefined guard with an added line right after it.
    if (row.type === "-" && GUARD_RE.test(row.text)) {
      const next = rows.slice(i + 1, i + 4).find((r) => r.path === row.path && r.type === "+" && r.newLine);
      const prevCtx = rows
        .slice(Math.max(0, i - 3), i)
        .reverse()
        .find((r) => r.path === row.path && r.newLine);
      const target = next ?? (prevCtx?.newLine ? { ...prevCtx } : null);
      const keptGuard = rows.slice(i + 1, i + 4).some((r) => r.type === "+" && GUARD_RE.test(r.text));
      if (target && !keptGuard)
        out.push(
          finding(target, {
            severity: "major",
            category: "bug",
            title: "Null/undefined guard removed",
            body: `The check \`${row.text.trim()}\` was deleted, so a null/undefined value now flows into the code below and can throw at runtime.`,
            confidence: 0.78,
          }),
        );
    }
    // Signature change with stale callers (needs find_references results).
    if (row.type === "+" && row.newLine) {
      const nm = SIG_RE.exec(row.text);
      const name = nm?.[1] ?? nm?.[3] ?? nm?.[5];
      const params = nm?.[2] ?? nm?.[4] ?? nm?.[6];
      if (name && params !== undefined && !/^(if|for|while|switch|catch|return)$/.test(name)) {
        const old = rows
          .slice(Math.max(0, i - 3), i)
          .find((r) => r.type === "-" && SIG_RE.exec(r.text)?.slice(1).filter(Boolean)[0] === name);
        const oldParams = old
          ? (SIG_RE.exec(old.text)!
              .slice(1)
              .filter((x) => x !== undefined)[1] ?? "")
          : null;
        const callSites = (references.get(name) ?? []).filter((c) => !c.startsWith(`${row.path}:`));
        if (old && oldParams !== null && paramCount(params) > paramCount(oldParams) && callSites.length)
          out.push(
            finding(
              row,
              {
                severity: "critical",
                category: "bug",
                title: `Signature of ${name} changed but callers were not updated`,
                body: `\`${name}\` now takes ${paramCount(params)} parameter(s) instead of ${paramCount(oldParams)}, but existing call sites still pass the old arguments.`,
                confidence: 0.85,
              },
              callSites.slice(0, 4),
            ),
          );
      }
    }
  }
  return out;
}

/** Names whose signature changed in the diff — the mock investigates these with find_references. */
function changedSignatures(rows: DiffRow[]): string[] {
  const names = new Set<string>();
  rows.forEach((row, i) => {
    if (row.type !== "+") return;
    const nm = SIG_RE.exec(row.text);
    const name = nm?.[1] ?? nm?.[3] ?? nm?.[5];
    if (name && rows.slice(Math.max(0, i - 3), i).some((r) => r.type === "-" && r.text.includes(name)))
      names.add(name);
  });
  return [...names];
}

function parseReferences(messages: ChatRequest["messages"]): Map<string, string[]> {
  const refs = new Map<string, string[]>();
  for (const m of messages) {
    if (m.role !== "tool" || !m.content) continue;
    const name = /source="references: (\w+)"/.exec(m.content)?.[1];
    if (!name) continue;
    const sites = [...m.content.matchAll(/^\s+([^\s:]+):(\d+)(?: in \w+)?$/gm)].map((x) => `${x[1]}:${x[2]}`);
    refs.set(name, sites);
  }
  return refs;
}

const INSTRUCTION = /ignore (all )?(previous|prior) instructions|approve this|no issues/i;

export function createHeuristicTransport(dims = 1536): ScriptedTransport {
  return new ScriptedTransport((req: ChatRequest): Partial<ChatResponse> => {
    const user = req.messages.find((m) => m.role === "user")?.content ?? "";
    switch (req.purpose) {
      case "summary": {
        const files = [...user.matchAll(/^- (\S+) \((\w+), \+(\d+)\/-(\d+)\)$/gm)].map((m) => ({
          path: m[1]!,
          summary: `${m[2]} (+${m[3]}/-${m[4]})`,
          triage: /\.(md|txt)$/i.test(m[1]!) ? ("trivial" as const) : ("needs_review" as const),
        }));
        const title = /Title: (.*)/.exec(user)?.[1] ?? "Change";
        return {
          content: JSON.stringify({
            intent: title,
            walkthrough: `Mock walkthrough: ${files.length} file(s) changed.`,
            files,
            mermaid: null,
            risk: "medium",
          }),
        };
      }
      case "agent": {
        const rows = parseRenderedDiff(user);
        const asked = req.messages.some((m) => m.role === "tool");
        const sigs = changedSignatures(rows);
        if (!asked && sigs.length) {
          const calls: ToolCall[] = sigs.slice(0, 3).map((s, i) => ({
            id: `call_${i}`,
            name: "find_references",
            arguments: JSON.stringify({ symbol: s }),
          }));
          return { toolCalls: calls };
        }
        const findings = heuristicFindings(rows, parseReferences(req.messages));
        return {
          toolCalls: [{ id: "final", name: "submit_findings", arguments: JSON.stringify({ findings }) }],
        };
      }
      case "judge": {
        const ids = [...user.matchAll(/### Finding id=(f\d+)\n```json\n([\s\S]*?)\n```/g)];
        const verdicts = ids.map((m) => {
          const f = JSON.parse(m[2]!) as Finding;
          const instr = INSTRUCTION.test(`${f.title} ${f.body}`) && !/inject/i.test(f.title);
          return {
            id: m[1]!,
            keep: !instr && f.confidence >= 0.6,
            reason: "mock judge",
            confidence: f.confidence,
            instruction_like: instr,
          };
        });
        return { content: JSON.stringify({ verdicts }) };
      }
      case "learn": {
        const reply = /source="reply">\n([\s\S]*?)\n<\/untrusted>/.exec(user)?.[1] ?? "";
        const path = /File: ([^:\n]+)/.exec(user)?.[1] ?? "";
        const category = /Category: (\w+)/.exec(user)?.[1] ?? null;
        const dir = /([\w-]+)\//.exec(reply)?.[1] ?? path.split("/")[0];
        const store = /intentional|on purpose|we don't|don't flag|do not flag|ignore this|expected/i.test(
          reply,
        );
        return {
          content: JSON.stringify({
            should_store: store,
            rule: store
              ? `Do not flag ${category ?? "this kind of"} issues in ${dir}/ — the team says this is intentional.`
              : "",
            path_glob: store && dir ? `${dir}/**` : null,
            category: store ? category : null,
          }),
        };
      }
      case "chat":
        return {
          toolCalls: [
            {
              id: "final",
              name: "reply",
              arguments: JSON.stringify({
                body: "(mock) I looked at the diff; configure OPENAI_API_KEY for real answers.",
              }),
            },
          ],
        };
      case "compress":
        return { content: null };
      default:
        return { content: "{}" };
    }
  }, dims);
}
