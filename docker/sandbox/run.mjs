// Entry point: node run.mjs --tools eslint,ruff,semgrep -- <files relative to /work>
// Prints ONE JSON object on stdout: { issues: [...], errors: [...] }.
// Each tool runs with its own timeout; one failing tool never hides the others' output.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const tools = (argv[argv.indexOf("--tools") + 1] ?? "").split(",").filter(Boolean);
const files = sep >= 0 ? argv.slice(sep + 1) : [];
const issues = [];
const errors = [];

const js = files.filter((f) => /\.(m|c)?(j|t)sx?$/.test(f));
const py = files.filter((f) => f.endsWith(".py"));

async function tool(name, cmd, args, parse) {
  try {
    const { stdout } = await run(cmd, args, {
      cwd: "/work",
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
    }).catch((e) => {
      // linters exit non-zero when they FIND problems — that's not a failure
      if (e.stdout) return { stdout: e.stdout };
      throw e;
    });
    parse(stdout);
  } catch (e) {
    errors.push(`${name}: ${String(e.message ?? e).split("\n")[0]}`);
  }
}

if (tools.includes("eslint") && js.length)
  await tool(
    "eslint",
    "eslint",
    [
      "--config",
      "/opt/reviewly/eslint.config.mjs",
      "--no-config-lookup",
      "--format",
      "json",
      "--no-warn-ignored",
      ...js,
    ],
    (out) => {
      for (const f of JSON.parse(out))
        for (const m of f.messages)
          issues.push({
            tool: "eslint",
            path: f.filePath.replace(/^\/work\//, ""),
            line: m.line ?? 1,
            rule: m.ruleId ?? "parse",
            message: m.message,
            severity: m.severity === 2 ? "error" : "warning",
          });
    },
  );

if (tools.includes("ruff") && py.length)
  await tool(
    "ruff",
    "ruff",
    [
      "check",
      "--config",
      "/opt/reviewly/ruff.toml",
      "--no-cache",
      "--output-format",
      "json",
      "--exit-zero",
      ...py,
    ],
    (out) => {
      for (const d of JSON.parse(out))
        issues.push({
          tool: "ruff",
          path: d.filename.replace(/^\/work\//, ""),
          line: d.location?.row ?? 1,
          rule: d.code ?? "ruff",
          message: d.message,
          severity: "warning",
        });
    },
  );

if (tools.includes("semgrep") && (js.length || py.length))
  await tool(
    "semgrep",
    "semgrep",
    [
      "scan",
      "--config",
      "/opt/reviewly/semgrep-rules.yml",
      "--json",
      "--metrics",
      "off",
      "--disable-version-check",
      "--quiet",
      ...js,
      ...py,
    ],
    (out) => {
      for (const r of JSON.parse(out).results ?? [])
        issues.push({
          tool: "semgrep",
          path: r.path,
          line: r.start?.line ?? 1,
          rule: r.check_id.split(".").pop(),
          message: r.extra?.message ?? "",
          severity: (r.extra?.severity ?? "WARNING").toLowerCase(),
        });
    },
  );

// tsc needs the project's dependencies to give useful answers, and installing them
// would mean running untrusted install scripts — so it is accepted but skipped.
if (tools.includes("tsc")) errors.push("tsc: skipped (needs project dependencies; see docs/DECISIONS.md)");

process.stdout.write(JSON.stringify({ issues, errors }));
