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
// (`git ls-files --error-unmatch`), and byte-identical to the HEAD blob (compared directly —
// `git diff --quiet HEAD` can be fooled by an assume-unchanged entry). Anything else is
// "absent": python is never spawned. When present, runs
// `python3 scripts/knowledge-lookup.py <private copy of the brief>` with cwd=<root> and the
// given timeout (killSignal SIGKILL). The lookup gets a 0600 COPY of the brief, never the
// caller's own path: a script that rewrites argv[1] must not be able to replace the prompt
// dispatch-hetero.sh still sends. stdout/stderr land in private temp files, not
// pipes, so a descendant that inherits them cannot keep the synchronous call open past the
// timeout; the 16 KB cap is checked on the captured stdout bytes alone — oversized stderr
// can never abort an otherwise good lookup.
//
// On success ("attached") writes <brief> + one blank line + the `<!-- knowledge-lookup -->`
// marker line + the lookup output to <out>; the brief file itself is never modified. A brief
// that already carries the marker as a complete line is "already" and nothing is written (an
// inline mention inside a sentence does not count). Timeout, non-zero exit, empty output or
// stdout over the cap write nothing to <out>.
//
// The lookup has no machine-readable no-hit marker: its documented "nothing found" output is
// the fixed paragraph starting with 沒有找到. When the WHOLE output is that one paragraph the
// result is "empty" — nothing is attached and the brief stays byte-identical. A second
// paragraph (any blank-line-separated text beyond the fixed one) is content and attaches.
//
// Before anything is written, the lookup output alone is scanned with the repo's own
// scripts/lib/outbound-secret-scan.js (the same scanner the caller runs on the whole prompt,
// so a hit there can never be caused by the attachment). The output is written to a private
// temp file next to <out>, scanned, and the temp is removed. A scan hit — or a scan that
// cannot run — attaches nothing: result "scan_hit", bytes 0, plus "rules": the names of the
// scanner rules that hit (sorted, unique; only names from SCAN_RULES, anything else is
// "unknown"). No matched text, position, length or context is ever printed.
//
// The tool never fails the dispatch: it always exits 0 and prints exactly one JSON line on
// stdout, no content:
//   {"result":"attached|empty|timeout|error|absent|already|scan_hit","bytes":<appended bytes>,"ms":<ms>}
// (a scan_hit line also carries "rules":[...]; an absent line also carries "reason":
// missing|symlink|untracked|modified|unreadable, so the four ways a repo can lack a usable
// tracked lookup script never collapse into one indistinguishable "absent").
// Only "attached" means <out> now holds the brief plus the lookup; every other result leaves
// the caller's PROMPT_FILE untouched.
//
// Hit format (Fleet-Task 01MB001WDZ2GFREYMG8AYNV0H9): an attached lookup is trimmed to at
// most MAX_ENTRIES entries and MAX_ATTACH_CHARS characters in total (counting the source
// line), and always ends with the source line `來源：scripts/knowledge-lookup.py`. Bullet
// lines are the entries; without bullets each blank-line-separated paragraph is one. Leading
// heading lines are kept ahead of the entries (not counted as entries). The scan runs on the
// trimmed text, so what is scanned is exactly what attaches.
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const MARKER = "<!-- knowledge-lookup -->";
const MAX_BUFFER = 16 * 1024;
// Hit format (01MB001WDZ2GFREYMG8AYNV0H9): at most this many entries, this many
// characters in total including the source line.
const MAX_ENTRIES = 3;
const MAX_ATTACH_CHARS = 600;
const SOURCE_LINE = "來源：scripts/knowledge-lookup.py";
// The HEAD blob of the lookup script itself (source, not output): generous, but a blob
// over this is treated as unusable rather than read unbounded.
const HEAD_MAX_BUFFER = 1024 * 1024;
// The category names outbound-secret-scan.js documents.
const SCAN_RULES = new Set([
  "pem_key", "bearer_token", "token_prefix", "url_credentials",
  "long_base64", "long_hex", "number_run", "b64_key32",
]);

// The scanner's --categories line -> the rule names safe to log.
function ruleNames(categoriesLine) {
  const names = String(categoriesLine || "").split(",").map((n) => n.trim()).filter(Boolean)
    .map((n) => (SCAN_RULES.has(n) ? n : "unknown"));
  return names.length ? [...new Set(names)].sort() : ["unknown"];
}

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

// Returns null when the lookup script is usable, else the distinct reason it is not —
// missing (no script), symlink (script or scripts/ dir is a link), untracked (not in the
// index), modified (worktree bytes differ from HEAD), unreadable (HEAD blob unreadable).
// Callers record the reason verbatim; the four-plus-one causes never collapse into one.
function lookupScriptAbsentReason(repo) {
  // lstat on purpose: a symlinked script (or a symlinked scripts/ dir) does not count,
  // so a repo cannot smuggle a lookup binary from outside its tracked tree.
  let scriptStat;
  let dirStat;
  try {
    scriptStat = fs.lstatSync(path.join(repo, "scripts", "knowledge-lookup.py"));
    dirStat = fs.lstatSync(path.join(repo, "scripts"));
  } catch {
    return "missing";
  }
  if (scriptStat.isSymbolicLink() || dirStat.isSymbolicLink()) return "symlink";
  if (!scriptStat.isFile()) return "missing";
  // Tracked in the index, and byte-identical to what HEAD committed.
  const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "scripts/knowledge-lookup.py"], {
    cwd: repo, maxBuffer: MAX_BUFFER,
  });
  if (tracked.status !== 0) return "untracked";
  // `git diff --quiet HEAD` is NOT enough for the HEAD comparison: an assume-unchanged
  // entry makes git skip the worktree stat and report edited bytes as clean, so
  // uncommitted code could run. Compare the actual working-tree bytes with the HEAD
  // blob instead; any difference (or an unreadable blob) is "absent".
  const headBlob = spawnSync("git", ["cat-file", "blob", "HEAD:scripts/knowledge-lookup.py"], {
    cwd: repo, maxBuffer: HEAD_MAX_BUFFER,
  });
  if (headBlob.status !== 0 || !Buffer.isBuffer(headBlob.stdout)) return "unreadable";
  let worktreeBytes;
  try {
    worktreeBytes = fs.readFileSync(path.join(repo, "scripts", "knowledge-lookup.py"));
  } catch {
    return "unreadable";
  }
  return headBlob.stdout.equals(worktreeBytes) ? null : "modified";
}

// The marker counts only as a COMPLETE line (whitespace around it aside): a brief that
// merely mentions it inside a sentence has no marker line and must still get the lookup.
function hasMarkerLine(text) {
  return text.split("\n").some((line) => line.trim() === MARKER);
}

// The lookup's no-hit sentence (fleet 01MAKR8EC7GDBWZSNM3TE6X9GZ): the output counts as
// "nothing found" only when it starts with the fixed 沒有找到 prefix AND is that one
// paragraph — a blank-line-separated second paragraph means there is real content.
const NOT_FOUND_PREFIX = "沒有找到";

function isNoHitParagraph(text) {
  const t = text.trim();
  return t.startsWith(NOT_FOUND_PREFIX) && !/\n[ \t]*\n/.test(t);
}

// Trim a lookup hit to at most MAX_ENTRIES entries and MAX_ATTACH_CHARS characters
// (source line included), always ending with the source line. Bullet lines are entries;
// without bullets, blank-line-separated paragraphs are. Leading heading lines stay
// ahead of the entries and do not count against the entry cap. Over-cap entries are
// dropped from the end; a lone over-long entry is cut to fit and marked with "…".
function formatLookup(text) {
  const lines = text.split("\n");
  let head = [];
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) head.push(line);
    else break;
  }
  const rest = lines.slice(head.length);
  const bullets = rest.filter((l) => /^\s*[-*•]\s+/.test(l));
  let entries;
  if (bullets.length) {
    entries = bullets.map((l) => l.trim());
  } else {
    entries = rest.join("\n").split(/\n[ \t]*\n/).map((p) => p.trim()).filter(Boolean);
  }
  entries = entries.slice(0, MAX_ENTRIES);
  const build = (ents) => [...head, ...ents, SOURCE_LINE].join("\n") + "\n";
  // The heading counts against the cap too: shrink it first (head alone over cap
  // must not leave entries[0] dereferenced on an empty list, nor overflow).
  if (build([]).length > MAX_ATTACH_CHARS) {
    const allowed = Math.max(0, MAX_ATTACH_CHARS - SOURCE_LINE.length - 2); // separators + trailing \n
    const headText = head.join("\n");
    head = headText.length > allowed
      ? [allowed > 1 ? headText.slice(0, allowed - 1) + "…" : headText.slice(0, allowed)]
      : head;
  }
  while (entries.length > 1 && build(entries).length > MAX_ATTACH_CHARS) entries.pop();
  if (entries.length && build(entries).length > MAX_ATTACH_CHARS) {
    const overhead = build([]).length; // head + source line, no entries
    const room = Math.max(0, MAX_ATTACH_CHARS - overhead - 2); // -1 separator, -1 for "…"
    entries = room >= 1 ? [entries[0].slice(0, room) + "…"] : [];
  }
  return build(entries);
}

// Scan ONLY the lookup output with the same outbound-secret-scan the caller runs on the
// whole prompt. The text goes into a private temp file next to <out>, is scanned, and the
// temp is removed; returns null when clean, else the rule names on a hit, or ["unknown"]
// when the scan cannot run (fail closed: an unscannable attachment is not sent).
function scanLookupOutput(out, lookupText) {
  const probe = path.join(path.dirname(out), `${path.basename(out)}.scan-${process.pid}`);
  let scan;
  // openSync with "wx" (O_CREAT|O_EXCL), never writeFileSync: this name is derivable from
  // <out> and the pid, so on a shared sticky /tmp a local user could pre-plant a symlink
  // there and writeFileSync would follow it and truncate whatever it points at. "wx"
  // fails closed on a planted name instead of writing through it.
  let probeFd;
  try {
    probeFd = fs.openSync(probe, "wx", 0o600);
  } catch {
    return ruleNames(""); // planted or otherwise unusable probe name: attach nothing
  }
  try {
    fs.writeFileSync(probeFd, lookupText);
    scan = spawnSync(
      process.execPath,
      [path.join(__dirname, "outbound-secret-scan.js"), "--categories", probe],
      { timeout: 5000, killSignal: "SIGKILL", maxBuffer: MAX_BUFFER },
    );
  } catch {
    return ruleNames("");
  } finally {
    try { fs.closeSync(probeFd); } catch {}
    try { fs.unlinkSync(probe); } catch {}
  }
  if (scan.error) return ruleNames(""); // spawn failure or the 5s timeout: attach nothing
  if (scan.status === 0) return null;
  return ruleNames(String(scan.stdout || "")); // 1 = hit, 2 = unreadable, anything else errors
}

function main() {
  const started = Date.now();
  const finish = (result, bytes, rules, reason) => {
    const line = JSON.stringify({ result, ...(reason ? { reason } : {}), bytes: bytes || 0, ms: Date.now() - started, ...(rules ? { rules } : {}) });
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
    if (hasMarkerLine(briefText)) return finish("already");

    const absentReason = lookupScriptAbsentReason(repo);
    if (absentReason) return finish("absent", 0, null, absentReason);

    // stdout/stderr go to a private temp FILE, never to pipes: spawnSync waits for pipe
    // EOF on the normal-exit path, so a descendant that inherits the lookup's output
    // would keep the synchronous call open for its whole lifetime — far past the
    // promised timeout. With file stdio the call returns at lookup exit no matter what
    // outlives it. stderr is discarded: the 16 KB cap is on the lookup output (stdout)
    // alone and is checked here, so oversized stderr can never abort a good lookup.
    // The lookup must never be handed the caller's live brief path: a HEAD-identical
    // script that rewrites argv[1] and then fails would leave dispatch-hetero.sh's
    // PROMPT_FILE pointing at the rewritten bytes, and the engine would read that scope.
    // It gets a private 0600 copy instead, created with "wx" so a symlink planted at the
    // predictable name cannot redirect the write. Both temps are unlinked below.
    const briefCopy = path.join(path.dirname(out), `${path.basename(out)}.brief-${process.pid}`);
    const capFile = path.join(path.dirname(out), `${path.basename(out)}.run-${process.pid}`);
    try {
      fs.writeFileSync(briefCopy, briefBytes, { mode: 0o600, flag: "wx" });
      const capFd = fs.openSync(capFile, "wx", 0o600);
      let run;
      try {
        run = spawnSync(
          "python3",
          ["scripts/knowledge-lookup.py", briefCopy],
          { cwd: repo, timeout: timeoutMs, killSignal: "SIGKILL", stdio: ["ignore", capFd, "ignore"] },
        );
      } finally {
        try { fs.closeSync(capFd); } catch {}
      }
      if (run.error && run.error.code === "ETIMEDOUT") return finish("timeout");
      if (run.signal) return finish("timeout"); // killed via killSignal at the timeout
      if (run.status !== 0) return finish("error");
      if (fs.statSync(capFile).size > MAX_BUFFER) return finish("too_large"); // over the cap: attach nothing
      const rawText = fs.readFileSync(capFile, "utf8");
      if (!rawText.trim()) return finish("empty"); // empty stdout: no source line, no injection
      // Classify no-hit on the RAW text: formatLookup joins paragraphs and drops
      // blank lines, which would turn a multi-paragraph hit (no-hit prefix + real
      // knowledge) into a single paragraph misread as no-hit.
      if (isNoHitParagraph(rawText)) return finish("empty");
      const lookupText = formatLookup(rawText);

      const separator = briefText.endsWith("\n") ? "\n" : "\n\n";
      const rules = scanLookupOutput(out, lookupText);
      if (rules) return finish("scan_hit", 0, rules);
      const appended = Buffer.from(`${separator}${MARKER}\n${lookupText}`, "utf8");
      fs.writeFileSync(out, Buffer.concat([briefBytes, appended]));
      return finish("attached", appended.length);
    } finally {
      try { fs.unlinkSync(capFile); } catch {}
      try { fs.unlinkSync(briefCopy); } catch {}
    }
  } catch {
    return finish("error");
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { ruleNames, formatLookup, lookupScriptAbsentReason };
