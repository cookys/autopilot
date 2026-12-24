# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# repo-residue-busy.test.sh — a worktree a process is using (cwd, exe or a mapped file inside it;
# /proc unreadable counts as in use) is class `busy`: never listed as removable, kept by manual and
# auto reap, re-checked right before the deletion. Incident: the fleet hub's detached worktree was
# offered for removal while its node process ran from it.
# All deletions happen on mktemp repos; test processes are started here and killed by recorded pid.
# RED at 102c3c6be (no busy class, no in-use check on reap): busy_cwd class expected busy got clean-integrated; needs_human listed the path; manual reap removed the directory (reap_cwd); exe/maps/unreadable-/proc cases likewise removed. Fixed: all assertions green.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/repo-residue-sweep.js"
export HOME="$TEST_TMP/home"
mkdir -p "$HOME/.autopilot"
# Removal records prefer ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl; an
# ambient host value would send the reaper's records into the live runtime log. Clear it so the
# documented $HOME/.autopilot fallback applies (same pattern as repo-residue-auto.test.sh).
export XDG_RUNTIME_DIR=""
export AUTOPILOT_RESIDUE_RECENT_HOURS=0
unset AUTOPILOT_RESIDUE_AUTO_REAP AUTOPILOT_RESIDUE_LEASE_HOURS AUTOPILOT_RESIDUE_ARCHIVE_BRANCH_DAYS AUTOPILOT_RESIDUE_PROC_ROOT
export AUTOPILOT_RESIDUE_AUTO_REAP=1 # explicit opt-in: auto reap is off by default

# The shared deletion rule judges merged against the remote trunk; a bare
# origin gives it one (without it the manual reap keeps every tree as
# merge_unknown).
export GIT_CONFIG_GLOBAL="$REPO_ROOT/scripts/lib/test-gitconfig"
export GIT_ALLOW_PROTOCOL=file

# The auto reap refuses every delete while the seat table is unreadable
# (seat_table_unavailable); a fake fleet answers `peers --json` with none.
FAKE_FLEET="$TEST_TMP/fake-fleet"
cat > "$FAKE_FLEET" <<'SH'
#!/bin/sh
printf '{"members":[],"hosts":[]}\n'
SH
chmod +x "$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"

PIDS=(); STARTED=()
track() { PIDS+=("$1"); STARTED+=("$1"); }   # every long-lived test process is started in THIS shell (never inside $(...), a pipe or a subshell function call) so its pid lands here
cleanup_pids() { local p; for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; }
trap 'cleanup_pids' EXIT

jx() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);let v;try{v=eval(process.argv[1]);}catch(e){v=undefined;}process.stdout.write(v===undefined?"<undef>":(typeof v==="string"?v:JSON.stringify(v)));})' "$2"; }

# <name> — repo with one integrated commit and a clean detached worktree at HEAD. Sets REPO and WT.
new_case() {
  REPO="$TEST_TMP/repo-$1"; WT="$TEST_TMP/wt-$1"
  mkdir -p "$REPO"
  git -C "$REPO" init -q -b develop
  git -C "$REPO" config user.email t@t; git -C "$REPO" config user.name t
  printf 'x\n' > "$REPO/a.txt"; git -C "$REPO" add a.txt; git -C "$REPO" commit -q -m base
  git init -q --bare "$TEST_TMP/origin-$1.git" -b develop
  git -C "$REPO" remote add origin "$TEST_TMP/origin-$1.git"
  git -C "$REPO" push -q origin HEAD:refs/heads/develop
  git -C "$REPO" worktree add -q --detach "$WT" HEAD
  printf 'mysleep\nlibz.so.1\n' >> "$REPO/.git/info/exclude"
  WT="$(cd "$WT" && pwd -P)"
}
wt_row() { jx "$1" "JSON.stringify(j.worktrees.find(w=>w.path.endsWith('/$(basename "$WT")')))"; }
scan() { (cd "$TEST_TMP" && node "$SCRIPT" scan --repo "$REPO" --integration-ref develop); }
reap_one() { (cd "$TEST_TMP" && node "$SCRIPT" reap --repo "$REPO" --yes --json --integration-ref develop --worktree "$WT" 2>/dev/null); }
# residued2-1224 E: the deletion-expecting reaps judge against a fake process table, so「會被刪」
# 不依賴主機真 /proc 的內容（真表上讀不到的 root 行程會把判定翻成保留）。每個案例一张新表：
# 表列會累積，前一案的列不能洩進下一案的判定。
reap_one_fake() {
  REAP_FAKE_N=$((REAP_FAKE_N+1))
  FAKE_PROC="$TEST_TMP/fake-proc-reap-$REAP_FAKE_N"; make_fake_proc
  (cd "$TEST_TMP" && AUTOPILOT_RESIDUE_PROC_ROOT="$FAKE_PROC" node "$SCRIPT" reap --repo "$REPO" --yes --json --integration-ref develop --worktree "$WT" 2>/dev/null)
}
REAP_FAKE_N=0
listed() { jx "$1" "j.needs_human.some(e=>e.path&&e.path.endsWith('/$(basename "$WT")'))"; }
class_of() { jx "$1" "j.worktrees.find(w=>w.path.endsWith('/'+'$(basename "$WT")')).class"; }

# --- 0. control: no process inside -> clean-integrated, listed, and reaped ---
new_case ctl
S="$(scan)"
assert_eq "$(class_of "$S")" "clean-integrated" "control: idle worktree is clean-integrated"
assert_eq "$(listed "$S" "$WT")" "true" "control: idle worktree is listed as removable"
R="$(reap_one_fake)"
[ -d "$WT" ] && fail "control: idle worktree must be removed" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))

# --- 1. cwd inside ---
new_case cwd
(cd "$WT" && exec sleep 300) & track $!
sleep 0.3
S="$(scan)"
assert_eq "$(class_of "$S")" "busy" "cwd: class busy"
assert_eq "$(listed "$S" "$WT")" "false" "cwd: not in needs_human"
assert_contains "$(wt_row "$S" "$WT")" "cwd" "cwd: reason names the cwd hit"
assert_contains "$(wt_row "$S" "$WT")" "${PIDS[-1]}" "cwd: reason names the pid"
R="$(reap_one)"
[ -d "$WT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "cwd: manual reap must keep the directory"
assert_eq "$(jx "$R" 'j.actions.worktrees_kept[0].class')" "busy" "cwd: reap reports kept busy"
assert_eq "$(jx "$R" 'j.actions.worktrees_kept[0].kept')" "true" "cwd: kept flag"

# --- 2. exe inside, cwd outside ---
new_case exe
cp "$(command -v sleep)" "$WT/mysleep"
(cd "$TEST_TMP" && exec "$WT/mysleep" 300) & track $!
sleep 0.3
S="$(scan)"
assert_eq "$(class_of "$S")" "busy" "exe: class busy with cwd outside"
assert_contains "$(wt_row "$S" "$WT")" "exe" "exe: reason names exe"
reap_one >/dev/null
[ -d "$WT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "exe: manual reap must keep the directory"

# --- 3. mapped file inside (LD_PRELOAD of a copied library), cwd and exe outside ---
new_case maps
LIB="$(ldconfig -p 2>/dev/null | awk '/libz\.so\.1 /{print $NF; exit}')"
[ -n "$LIB" ] || LIB="$(ls /lib/x86_64-linux-gnu/libz.so.1 /usr/lib/*/libz.so.1 2>/dev/null | head -1)"
if [ -n "$LIB" ] && [ -f "$LIB" ]; then
  cp "$LIB" "$WT/libz.so.1"
  (cd "$TEST_TMP" && LD_PRELOAD="$WT/libz.so.1" exec sleep 300) & track $!
  sleep 0.3
  S="$(scan)"
  assert_eq "$(class_of "$S")" "busy" "maps: class busy with cwd and exe outside"
  assert_contains "$(wt_row "$S" "$WT")" "maps" "maps: reason names maps"
  reap_one >/dev/null
  [ -d "$WT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "maps: manual reap must keep the directory"
else
  fail "maps: no libz.so.1 found to preload"
fi

# --- 4. /proc unreadable (injected root) -> unknowable -> the deletion re-check fails closed ---
new_case noproc
export AUTOPILOT_RESIDUE_PROC_ROOT="$TEST_TMP/no-such-proc"
S="$(scan)"
# 行為真的變了（b4daeef16）：scan 的類別不再把「無法判定」標成 busy —— busy 只留給
# 讀得到的行程證據；unknowable 改記在 cwd_busy=null，保護移到刪除當下的重查
# （下一題：manual reap 仍然保留目錄）。原斷言：class 'busy' 且不在 needs_human。
assert_eq "$(class_of "$S")" "clean-integrated" "noproc: unreadable /proc keeps the content class"
assert_eq "$(jx "$S" "j.worktrees.find(w=>w.path.endsWith('/wt-noproc')).cwd_busy")" "null" "noproc: unreadable /proc is cwd_busy null (unknowable)"
reap_one >/dev/null
[ -d "$WT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "noproc: manual reap must keep the directory"
unset AUTOPILOT_RESIDUE_PROC_ROOT

# --- 5. process starts AFTER the scan: reap re-checks before deleting ---
new_case late
S="$(scan)"
assert_eq "$(listed "$S" "$WT")" "true" "late: listed at scan time"
(cd "$WT" && exec sleep 300) & track $!
sleep 0.3
reap_one >/dev/null
[ -d "$WT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "late: reap must re-check and keep the directory"

# --- 5b. node script run by absolute path with the cwd outside (the hub case): exe is the system node, the
# script was read and closed, so only /proc/<pid>/cmdline names the worktree ---
new_case node
printf 'setTimeout(()=>{}, 300000)\n' > "$WT/x.js"; printf 'x.js\n' >> "$REPO/.git/info/exclude"
(cd "$TEST_TMP" && exec node "$WT/x.js") & track $!
sleep 0.5
S="$(scan)"
assert_eq "$(class_of "$S")" "busy" "node abs: class busy with cwd outside"
assert_contains "$(wt_row "$S" "$WT")" "cmdline" "node abs: reason names cmdline"
reap_one >/dev/null
[ -d "$WT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "node abs: manual reap must keep the directory"

# relative argument resolved against the process's cwd, through a symlink
new_case noderel
printf 'setTimeout(()=>{}, 300000)\n' > "$WT/x.js"; printf 'x.js\n' >> "$REPO/.git/info/exclude"
ln -s "$WT" "$TEST_TMP/link-noderel"
(cd "$TEST_TMP" && exec node "link-noderel/x.js") & track $!
sleep 0.5
S="$(scan)"
assert_eq "$(class_of "$S")" "busy" "node rel+symlink: class busy"
assert_contains "$(wt_row "$S" "$WT")" "cmdline" "node rel+symlink: reason names cmdline"

# a file held open (fd) with cwd, exe and arguments all outside
new_case fd
printf 'data\n' > "$WT/held.txt"; printf 'held.txt\n' >> "$REPO/.git/info/exclude"
(cd "$TEST_TMP" && exec 3< "$WT/held.txt" && exec sleep 300) & track $!
sleep 0.3
S="$(scan)"
assert_eq "$(class_of "$S")" "busy" "fd: class busy"
assert_contains "$(wt_row "$S" "$WT")" "fd" "fd: reason names fd"

# --- 5c. unknown semantics: ONE readable item anywhere means the table is readable ---
new_case unk
FP="$TEST_TMP/fakeproc"; mkdir -p "$FP/4242"
export AUTOPILOT_RESIDUE_PROC_ROOT="$FP"
S="$(scan)"
# 行為真的變了（b4daeef16）：一個讀不到任何欄位的 pid 目錄 → 使用狀態 unknowable →
# 類別維持內容類別，unknowable 記在 cwd_busy=null。原斷言：class 'busy'。
assert_eq "$(class_of "$S")" "clean-integrated" "unknown: a pid dir with nothing readable -> unknowable, content class stays"
assert_eq "$(jx "$S" "j.worktrees.find(w=>w.path.endsWith('/wt-unk')).cwd_busy")" "null" "unknown: nothing readable is cwd_busy null"
ln -s /bin/true "$FP/4242/exe"            # exe readable, no cwd, no maps, no cmdline
S="$(scan)"
assert_eq "$(class_of "$S")" "clean-integrated" "unknown: only exe readable is NOT unknown (idle worktree stays clean-integrated)"
printf 'node\0%s/x.js\0' "$WT" > "$FP/4242/cmdline"   # now a readable cmdline names the worktree
S="$(scan)"
assert_eq "$(class_of "$S")" "busy" "unknown: cmdline-only evidence still marks it busy"
unset AUTOPILOT_RESIDUE_PROC_ROOT

# --- 5e. residued2-1224 共用反證: 假行程表裡一筆讀不到的 root 行程 → 保留，刪除原因需要 root 查詢
new_case mystery
make_fake_proc
fake_proc_add_root_mystery 4243
export AUTOPILOT_RESIDUE_PROC_ROOT="$FAKE_PROC"
S="$(scan)"
assert_eq "$(class_of "$S")" "clean-integrated" "mystery: scan class stays content-based (cwd_busy carries the unknowable)"
R="$(reap_one)"
[ -d "$WT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "mystery: an unreadable root row must keep the worktree"
assert_contains "$R" "needs_root_query" "mystery: the keep reason needs a root query"
unset AUTOPILOT_RESIDUE_PROC_ROOT

# --- 5d. auto reap: branch + valid schema=2 marker + expired lease; control reaps, then in use by cwd/exe/maps/node-arg keeps ---
auto_case() { # <name> <starter fn>
  new_case "$1"
  git -C "$REPO" worktree remove --force "$WT"; git -C "$REPO" worktree add -q -b "br-$1" "$WT" HEAD
  WT="$(cd "$WT" && pwd -P)"
  printf 'mysleep\nlibz.so.1\nx.js\n.autopilot-worktree\n.autopilot-worktree.lock\n' >> "$REPO/.git/info/exclude"
  local base; base="$(git -C "$REPO" rev-parse HEAD)"
  printf 'created_at=%s\nbranch=br-%s\nbase_sha=%s\nrun_id=run-%s\nroot_run_id=root-%s\nloop_id=run-%s\nschema=2\n' "$(( $(date +%s) - 360000 ))" "$1" "$base" "$1" "$1" "$1" > "$WT/.autopilot-worktree"
  # The release condition (findings 2/4) only judges a marker worktree that carries its lifetime
  # lock AND a residue record with a DEAD registered run family. Wire the judged shape so this
  # control still proves the release path removes an idle integrated tree (the conservative
  # direction: an unregistered or lock-less tree is kept, never removed).
  : > "$WT/.autopilot-worktree.lock"
  mkdir -p "$REPO/.git/autopilot/residue"
  printf '{"run_id":"run-%s","branch":"br-%s","worktree":"%s","state":"open","run_pgid":2147483647,"run_sid":2147483646}\n' "$1" "$1" "$WT" > "$REPO/.git/autopilot/residue/run-$1.json"
  # The release condition pins ONE develop_sha from an identity-verified remote (weak-merge-proof
  # fix): the pin must name the remote this repo actually has. new_case already wired origin to a
  # bare clone of this repo, so the pin resolves to that remote's develop tip — the worktree's own
  # base.
  git -C "$REPO" config autopilot.identityRemote origin
  git -C "$REPO" config autopilot.identityRemoteUrl "$(git -C "$REPO" remote get-url origin)"
  FAKE_PROC="$TEST_TMP/fake-proc-auto-$1"; make_fake_proc
  export AUTOPILOT_RESIDUE_PROC_ROOT="$FAKE_PROC"
  [ -n "${2:-}" ] && { "$2"; fake_proc_add_row "${STARTED[${#STARTED[@]}-1]}" "$WT"; } # 假行程表：被啟動真行程的可讀列（cwd → 工作樹）
  sleep 0.4
  (cd "$TEST_TMP" && AUTOPILOT_RESIDUE_PROC_ROOT="$FAKE_PROC" node "$SCRIPT" reap --repo "$REPO" --auto --yes --integration-ref develop > "$TEST_TMP/auto.out" 2>&1)
}
st_cwd() { (cd "$WT" && exec sleep 300 >/dev/null 2>&1) & track $!; }
st_exe() { cp "$(command -v sleep)" "$WT/mysleep"; (cd "$TEST_TMP" && exec "$WT/mysleep" 300 >/dev/null 2>&1) & track $!; }
st_maps() { cp "$LIB" "$WT/libz.so.1"; (cd "$TEST_TMP" && LD_PRELOAD="$WT/libz.so.1" exec sleep 300 >/dev/null 2>&1) & track $!; }
st_node() { printf 'setTimeout(()=>{}, 300000)\n' > "$WT/x.js"; (cd "$TEST_TMP" && exec node "$WT/x.js" >/dev/null 2>&1) & track $!; }
auto_case actl ""; OUT="$(cat "$TEST_TMP/auto.out")"; WT="$TEST_TMP/wt-actl"
[ -d "$WT" ] && fail "auto control: an idle expired-lease integrated marker worktree must be removed ($OUT)" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
N0=${#STARTED[@]}
for kind in cwd exe maps node; do
  auto_case "a$kind" "st_$kind"; OUT="$(cat "$TEST_TMP/auto.out")"; WT="$TEST_TMP/wt-a$kind"
  [ -d "$WT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "auto $kind: directory must be kept"
  assert_contains "$OUT" "process_" "auto $kind: reported kept with a process_* reason"
done
assert_eq "$(( ${#STARTED[@]} - N0 ))" "4" "auto: the four starter pids are tracked in the parent shell"
cleanup_pids; PIDS=()
unset AUTOPILOT_RESIDUE_PROC_ROOT FAKE_PROC # 之後的案例回到真 /proc（掃描）或各案新表（reap_one_fake）

# --- 6. once the process is gone the worktree is clean-integrated again and can be reaped ---
new_case gone
(cd "$WT" && exec sleep 300 >/dev/null 2>&1) & track $!
sleep 0.3
assert_eq "$(class_of "$(scan)")" "busy" "gone: busy while the process lives"
cleanup_pids; PIDS=(); sleep 0.3
S="$(scan)"
assert_eq "$(class_of "$S")" "clean-integrated" "after exit: clean-integrated again"
reap_one_fake >/dev/null
[ -d "$WT" ] && fail "after exit: reap must remove it" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))

# --- end: every process this test started is really gone (read /proc/<pid>, never a name search) ---
cleanup_pids; wait 2>/dev/null; sleep 0.3
ALIVE=""; for p in "${STARTED[@]}"; do [ -e "/proc/$p" ] && ALIVE="$ALIVE $p"; done
assert_eq "$ALIVE" "" "no started process survives the test"
assert_eq "$([ "${#STARTED[@]}" -ge 12 ] && echo yes || echo no)" "yes" "the pid list is not empty by accident (${#STARTED[@]} started)"

finalize_test
