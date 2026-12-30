#!/bin/sh
# hook-cpu-window.sh — per-hook CPU seconds over the last N minutes of a hook stats JSONL (hookcpu5).
# Usage: sh scripts/hook-cpu-window.sh <jsonl-path> <minutes> [--now <ISO>]
# The path is required: this script never guesses a default and never reads ~/.claude. It reads the
# rotation set for that path oldest first — <path>.2, then <path>.1, then <path> itself (missing
# rotations are skipped; <path> itself missing is still exit 2), so rows in rotated files are not
# undercounted. Rows are the
# guard-stats shape {hook, at, cpu_user_s?, cpu_sys_s?} plus the {"kind":"proc"} process rows
# (單 01M9V94HT5PSXH5PH9X1P428SF: cpu_s?/child_cpu_s?, one row per hook node process). A proc row
# with at:null (sh fast path; no date(1)) takes the previous row's timestamp, carried across
# rotation files (prevT is not reset per file), so it lands in that row's hour and window. With no
# earlier timestamp it is skipped. A row without
# CPU fields counts as a row with 0 s. Output is one line per hook, biggest first:
# `<hook>\t<rows>\t<guard cpu_s>` then a `TOTAL` line carrying BOTH numbers side by side:
# `TOTAL\t<rows>\t<guard dedup cpu_s>\t<proc rows>\t<proc cpu_s>`.
#   col 3 = 守門列去重: guard rows with the same-process re-reports collapsed. Rows with a pid are
#           grouped by it (a smaller value = the pid was reused). Without one: rows sorted by time, a row whose cumulative CPU is >= the previous row's within 2 s continues that process's
#           group and only the group's LAST (largest) value is summed. Exact for chain member rows;
#           a heuristic for anything else (two independent runs of one hook inside 2 s with a
#           non-decreasing CPU read as one process).
#   col 5 = 行程列合計: sum of proc rows' cpu_s + child_cpu_s — the per-process truth going forward
#           (null CPU counts as 0, the row still counts).
# Torn / non-object / unparsable-time rows are skipped. Exit 2 on usage error. Read-only, no network.
file=$1
mins=$2
now=
[ "$3" = --now ] && now=$4
case $mins in ''|*[!0-9]*|0) echo "usage: hook-cpu-window.sh <jsonl-path> <minutes> [--now <ISO>]" >&2; exit 2 ;; esac
[ -n "$file" ] && [ -r "$file" ] || { echo "hook-cpu-window: cannot read '$file'" >&2; exit 2; }
exec node -e '
const fs = require("fs");
const [file, mins, nowArg] = process.argv.slice(1);
const end = nowArg ? Date.parse(nowArg) : Date.now();
if (!Number.isFinite(end)) { console.error("hook-cpu-window: bad --now"); process.exit(2); }
const from = end - Number(mins) * 60000;
const by = new Map();
const procBy = new Map();
const gateRows = []; // {at, cpu} in file order, window-filtered, for the same-process dedup
let prevT = null; // last row that carried its own timestamp, carried across rotation files
for (const path of [file + ".2", file + ".1", file]) {
  if (!fs.existsSync(path)) continue; // missing rotations are skipped; `file` itself was checked above
  for (const line of fs.readFileSync(path, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (!r || typeof r !== "object" || typeof r.hook !== "string") continue;
  let t = Date.parse(r.at);
  if (Number.isFinite(t)) prevT = t;
  else if (r.kind === "proc" && r.at == null && prevT != null) t = prevT;
  if (!Number.isFinite(t) || t < from || t > end) continue;
  if (r.kind === "proc") {
    const cpu = (Number(r.cpu_s) || 0) + (Number(r.child_cpu_s) || 0);
    const e = procBy.get(r.hook) || { rows: 0, cpu: 0 };
    e.rows += 1; e.cpu += cpu; procBy.set(r.hook, e);
    continue;
  }
  const cpu = (Number(r.cpu_user_s) || 0) + (Number(r.cpu_sys_s) || 0);
  const e = by.get(r.hook) || { rows: 0, cpu: 0 };
  e.rows += 1; e.cpu += cpu; by.set(r.hook, e);
  const pid = /^[1-9][0-9]*$/.test(String(r.pid)) ? String(r.pid) : "";
  gateRows.push({ at: t, cpu, pid });
  }
}
// 守門列去重: one process re-reports its cumulative CPU per member; collapse each such run into its
// last value. A reset (smaller CPU = a new process) or a >2 s gap starts a new group.
gateRows.sort((a, b) => a.at - b.at);
let dedup = 0, prev = null;
const byPid = new Map(); // pid -> its last cumulative value
for (const g of gateRows) {
  if (g.pid) {
    const last = byPid.get(g.pid);
    if (last !== undefined && g.cpu < last) dedup += last;
    byPid.set(g.pid, g.cpu);
    continue;
  }
  if (prev && g.cpu >= prev.cpu && g.at - prev.at <= 2000) { prev = g; continue; }
  if (prev) dedup += prev.cpu;
  prev = g;
}
if (prev) dedup += prev.cpu;
for (const cpu of byPid.values()) dedup += cpu;
let rows = 0, procRows = 0, procCpu = 0;
const keys = [...by.keys()];
for (const hook of keys.sort((a, b) => (by.get(b).cpu - by.get(a).cpu) || a.localeCompare(b))) {
  const e = by.get(hook);
  console.log(`${hook}\t${e.rows}\t${e.cpu.toFixed(3)}`); rows += e.rows;
}
for (const e of procBy.values()) { procRows += e.rows; procCpu += e.cpu; }
// Col 3 is the deduped guard total. The per-hook lines above stay the raw sums; adding those
// lines double-counts a process that re-reports a cumulative counter.
console.log(`TOTAL\t${rows}\t${dedup.toFixed(3)}\t${procRows}\t${procCpu.toFixed(3)}`);
' "$file" "$mins" "$now"
