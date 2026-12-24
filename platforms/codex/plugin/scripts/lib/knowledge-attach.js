#!/usr/bin/env node
// knowledge-attach.js — append a target repo's own prior-art lookup to a dispatch brief.
//
// Contract (Fleet-Task 01MAKR8EC7GDBWZSNM3TE6X9GZ): the caller (dispatch-hetero.sh, after the
// scaffold envelope, before the outbound scans) runs:
//
//   node scripts/lib/knowledge-attach.js --repo <root> --brief <brief-file> \
//        --out <output-file> --timeout-ms <millis>
//
// The lookup counts as present only when <root>/scripts/knowledge-lookup.py is ALL of:
// a regular file, not a symlink (the scripts/ dir is not a symlink either), tracked by git
// (`git ls-files --error-unmatch`), and identical to HEAD (`git diff --quiet HEAD --`). Anything
// else is "absent": python is never spawned. When present, runs
// `python3 scripts/knowledge-lookup.py <absolute brief path>` with cwd=<root>, the given
// timeout (killSignal SIGKILL) and a 16 KB stdout cap.
//
// On success ("attached") writes <brief> + one blank line + the `<!-- knowledge-lookup -->`
// marker line + the lookup output to <out>; the brief file itself is never modified. A brief
// that already carries the marker is "already" and nothing is written. Timeout, non-zero exit,
// empty output or output over the cap write nothing to <out>.
//
// Before anything is written, the lookup output alone is scanned with the repo's own
// scripts/lib/outbound-secret-scan.js (the same scanner the caller runs on the whole prompt,
// so a hit there can never be caused by the attachment). The output is written to a private
// temp file next to <out>, scanned, and the temp is removed. A scan hit — or a scan that
// cannot run — attaches nothing: result "scan_hit", bytes 0, and no category is printed.
//
// The tool never fails the dispatch: it always exits 0 and prints exactly one JSON line on
// stdout, no content:
//   {"result":"attached|empty|timeout|error|absent|already|scan_hit","bytes":<appended bytes>,"ms":<ms>}
// Only "attached" means <out> now holds the brief plus the lookup; every other result leaves
// the caller's PROMPT_FILE untouched.
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const MARKER = "<!-- knowledge-lookup -->";
const MAX_BUFFER = 16 * 1024;

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        opts[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (i + 1 < argv.length) {
        opts[arg.slice(2)] = argv[++i];
      }
    }
  }
  return opts;
}

function lookupScriptUsable(repo) {
  // lstat on purpose: a symlinked script (or a symlinked scripts/ dir) does not count,
  // so a repo cannot smuggle a lookup binary from outside its tracked tree.
  let scriptStat;
  let dirStat;
  try {
    scriptStat = fs.lstatSync(path.join(repo, "scripts", "knowledge-lookup.py"));
    dirStat = fs.lstatSync(path.join(repo, "scripts"));
  } catch {
    return false;
  }
  if (!scriptStat.isFile() || scriptStat.isSymbolicLink() || dirStat.isSymbolicLink()) return false;
  // Tracked in the index, and byte-identical to what HEAD committed.
  const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "scripts/knowledge-lookup.py"], {
    cwd: repo, maxBuffer: MAX_BUFFER,
  });
  if (tracked.status !== 0) return false;
  const sameAsHead = spawnSync("git", ["diff", "--quiet", "HEAD", "--", "scripts/knowledge-lookup.py"], {
    cwd: repo, maxBuffer: MAX_BUFFER,
  });
  return sameAsHead.status === 0;
}

// Scan ONLY the lookup output with the same outbound-secret-scan the caller runs on the
// whole prompt. The text goes into a private temp file next to <out>, is scanned, and the
// temp is removed; returns true when clean, false on a hit or when the scan cannot run
// (fail closed: an unscannable attachment is not sent).
function scanLookupOutput(out, lookupText) {
  const probe = path.join(path.dirname(out), `${path.basename(out)}.scan-${process.pid}`);
  let scan;
  try {
    fs.writeFileSync(probe, lookupText, { mode: 0o600 });
    scan = spawnSync(
      process.execPath,
      [path.join(__dirname, "outbound-secret-scan.js"), "--categories", probe],
      { timeout: 5000, killSignal: "SIGKILL", maxBuffer: MAX_BUFFER },
    );
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(probe); } catch {}
  }
  if (scan.error) return false; // spawn failure or the 5s timeout: attach nothing
  return scan.status === 0; // 1 = hit, 2 = unreadable, anything else counts as an error
}

function main() {
  const started = Date.now();
  const finish = (result, bytes) => {
    const line = JSON.stringify({ result, bytes: bytes || 0, ms: Date.now() - started });
    process.stdout.write(line + "\n");
    return 0;
  };
  try {
    const opts = parseArgs(process.argv.slice(2));
    const repo = opts.repo;
    const brief = opts.brief;
    const out = opts.out;
    const timeoutMs = Number.parseInt(opts["timeout-ms"], 10);
    if (!repo || !brief || !out || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return finish("error");
    }
    let briefBytes;
    try {
      briefBytes = fs.readFileSync(brief);
    } catch {
      return finish("error");
    }
    const briefText = briefBytes.toString("utf8");
    if (briefText.includes(MARKER)) return finish("already");

    if (!lookupScriptUsable(repo)) return finish("absent");

    const run = spawnSync(
      "python3",
      ["scripts/knowledge-lookup.py", path.resolve(brief)],
      { cwd: repo, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: MAX_BUFFER },
    );
    if (run.error && run.error.code === "ETIMEDOUT") return finish("timeout");
    if (run.signal) return finish("timeout"); // killed via killSignal at the timeout
    if (run.status !== 0) return finish("error");
    const lookupText = run.stdout ? run.stdout.toString("utf8") : "";
    if (lookupText.trim().length === 0) return finish("empty");

    const separator = briefText.endsWith("\n") ? "\n" : "\n\n";
    if (!scanLookupOutput(out, lookupText)) return finish("scan_hit");
    const appended = Buffer.from(`${separator}${MARKER}\n${lookupText}`, "utf8");
    fs.writeFileSync(out, Buffer.concat([briefBytes, appended]));
    return finish("attached", appended.length);
  } catch {
    return finish("error");
  }
}

process.exitCode = main();
