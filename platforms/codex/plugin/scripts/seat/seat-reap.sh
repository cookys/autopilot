#!/bin/bash
# seat-reap.sh — 併後收分支和工作樹。預設空跑，加 --apply 才刪。分支符合 SEAT_REAP_PROTECT（空白分隔的 glob）照 protected 處理。
# 用法: seat-reap.sh [--repo DIR] [--target REF] [--remote origin] [--hold-task ID]... [分支名或樹路徑 ...]
#       套用再加: --apply --log FILE.tsv（必填），要刪的名稱一個個列出；
#       --hold-task（查有沒有「不刪不改」）或明寫 --no-hold-check。
#       讀不到的行程：--accept-unseen 只放行別的帳號的；自己帳號的看過後用 --accept-own-pid 行程號[,行程號] 逐一指定。
# 空跑不給名稱就掃全部附加樹。任何一項查不到都算「不收」。套用時有任何一項沒刪乾淨，結束碼就不是 0。
set -u
export LC_ALL=C
die() { echo "$*" >&2; exit 2; }
val() { [ $# -ge 2 ] && [ -n "$2" ] && [ "${2#--}" = "$2" ] || die "$1 缺值"; }
repo=.; target=origin/master; remote=origin; log=; apply=0; nohold=0; unseen_ok=0; ownok=,; target_set=0; holds=(); items=()
FLEET=${FLEET_BIN:-fleet}
while [ $# -gt 0 ]; do case $1 in
  --repo) val "$@"; repo=$2; shift 2;; --target) val "$@"; target=$2; target_set=1; shift 2;; --remote) val "$@"; remote=$2; shift 2;;
  --hold-task) val "$@"; holds+=("$2"); shift 2;; --log) val "$@"; log=$2; shift 2;;
  --apply) apply=1; shift;; --no-hold-check) nohold=1; shift;; --accept-unseen) unseen_ok=1; shift;;
  --accept-own-pid) val "$@"; [[ $2 =~ ^[0-9]+(,[0-9]+)*$ ]] || die "--accept-own-pid 只收行程號"; ownok=$ownok$2,; shift 2;;
  -h|--help) sed -n 2,7p "$0"; exit 0;; -*) die "不認得 $1";; *) items+=("$1"); shift;; esac; done
if [ $apply = 1 ]; then
  [ ${#items[@]} -gt 0 ] || die "--apply 要列出名稱，不可掃全部"
  [ -n "$log" ] || die "--apply 要給 --log"
  [ ${#holds[@]} -gt 0 ] || [ $nohold = 1 ] || die "--apply 要給 --hold-task 或 --no-hold-check"
fi
repo=$(git -C "$repo" rev-parse --show-toplevel) || die "不是 git repo"
G() { git -C "$repo" "$@"; }
# 不帶 --target 時自動判斷主幹：origin/HEAD 優先，再退 origin/develop
if [ $target_set = 0 ]; then
  _main=$(G symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || :)
  if [ -n "$_main" ] && G rev-parse -q --verify "$_main^{commit}" >/dev/null 2>&1; then target=$_main
  elif G rev-parse -q --verify "origin/develop^{commit}" >/dev/null 2>&1; then target=origin/develop
  else die "查不到主幹：origin/HEAD 與 origin/develop 都沒有（可明寫 --target）"; fi
  unset _main
fi
# 假的行程目錄只准測試用：要和 repo、它的本機遠端放在同一個暫存目錄
if [ -n "${SEAT_PROC_ROOT+x}" ]; then
  tdir=$(dirname "$SEAT_PROC_ROOT"); rurl=$(G remote get-url "$remote" 2>/dev/null)
  [ "$tdir" != / ] && [ "$(dirname "$repo")" = "$tdir" ] && [ "$(dirname "$rurl")" = "$tdir" ] || die "SEAT_PROC_ROOT 只准測試用，停"
fi
G rev-parse -q --verify "$target^{commit}" >/dev/null || die "查不到 $target"
tmp=
trap '[ -z "$tmp" ] || rm -rf "${tmp:?}"' EXIT
tmp=$(mktemp -d -t seat-reap.XXXXXX) || exit 2

# 保護單全文和遠端分支同時抓；失敗要留下記號，不可當成「沒有」
for t in "${holds[@]+"${holds[@]}"}"; do
  ( "$FLEET" task show "$t" --full --all > "$tmp/hold.$t" 2>&1 && grep -qF -- "$t" "$tmp/hold.$t" || : > "$tmp/holdfail" ) &
done
( G ls-remote --heads "$remote" > "$tmp/remote" 2>/dev/null || : > "$tmp/remotefail" ) &
wait
# 路徑<TAB>分支<TAB>鎖
G worktree list --porcelain > "$tmp/porcelain" || die "讀不到工作樹清單"
awk 'function out(){ if (p != "") print p "\t" b "\t" l }
  /^worktree /{out(); p=substr($0,10); b="(none)"; l="-"} /^branch /{b=substr($0,8); sub("^refs/heads/","",b)}
  /^detached/{b="(detached)"} /^locked/{l="locked"} END{out()}' "$tmp/porcelain" > "$tmp/wt"
main=$(head -1 "$tmp/wt" | cut -f1)
[ ${#items[@]} -gt 0 ] || while IFS=$'\t' read -r p _; do [ "$p" = "$main" ] || items+=("$p"); done < "$tmp/wt"

# 第一行印「在用的行程數<TAB>讀不到的別帳號行程數<TAB>資料不全的數量<TAB>讀不到的程式名」，之後一行一個讀不到的自己帳號行程
# （行程號、名稱、開始時間；沙箱裡的派工最可能在這裡）。看工作目錄、開著的檔、命令列。
procs() { SEAT_P=$1 SEAT_SELF=$$ python3 -I - <<'PY'
import collections, os, re, stat, time
p, root = os.environ["SEAT_P"], os.environ.get("SEAT_PROC_ROOT", "/proc")
inside = lambda x: x == p or x.startswith(p + "/")
arg = re.compile(re.escape(p) + r"(?![\w.-])")
def status(pid):
    with open(f"{root}/{pid}/status", errors="replace") as f:
        return dict(l.rstrip("\n").split(":\t", 1) for l in f if ":\t" in l)
# 自己和上層行程的命令列本來就有這條路徑，不算在用（工作目錄照算）
mine, q = set(), os.environ["SEAT_SELF"]
while q not in ("0", "") and q not in mine:
    mine.add(q)
    try: q = status(q).get("PPid", "0").strip()
    except OSError: break
# 上層有一層只准擁有者進入時，其他一般帳號進不來；root 和擁有者照查
private, d = None, os.path.dirname(p)
while d != "/":
    s = os.stat(d)
    if not s.st_mode & (stat.S_IXGRP | stat.S_IXOTH): private = s.st_uid
    d = os.path.dirname(d)
def started(pid):
    try:
        with open("/proc/stat") as f: boot = next(int(l.split()[1]) for l in f if l.startswith("btime "))
        with open(f"{root}/{pid}/stat", errors="replace") as f: ticks = int(f.read().rpartition(")")[2].split()[19])
        return time.strftime("%m-%d %H:%M:%S", time.localtime(boot + ticks / os.sysconf("SC_CLK_TCK")))
    except (OSError, ValueError, IndexError, StopIteration): return "開始時間查不到"
own, nodata = [], 0
hit, unseen, pids = 0, collections.Counter(), [x for x in os.listdir(root) if x.isdigit()]
for pid in pids:
    base = f"{root}/{pid}"
    try:
        st = status(pid)
        if st.get("State", "").startswith("Z") or st.get("Kthread", "0").strip() == "1": continue
        uid = int(st["Uid"].split()[0])
    except (FileNotFoundError, ProcessLookupError): continue
    except (OSError, KeyError, ValueError, IndexError): nodata += 1; continue
    used = blind = False
    try:
        with open(base + "/cmdline", "rb") as f: cmd = f.read().replace(b"\0", b"\n").decode(errors="replace")
        used = pid not in mine and bool(arg.search(cmd))
    except (FileNotFoundError, ProcessLookupError): continue
    except OSError: blind = True
    try:
        used = used or inside(os.readlink(base + "/cwd"))
        for fd in os.listdir(base + "/fd"):
            try: used = used or inside(os.readlink(f"{base}/fd/{fd}"))
            except (FileNotFoundError, ProcessLookupError): pass
    except (FileNotFoundError, ProcessLookupError): pass
    except OSError: blind = True
    if used: hit += 1
    elif blind and (private is None or uid in (0, private)):
        unseen[st.get("Name", "?").strip()] += 1
        if uid == os.getuid(): own.append(f'{pid}\t{st.get("Name", "?").strip()}\t{started(pid)}')
if not pids: nodata += 1
print(hit, sum(unseen.values()) - len(own), nodata, ",".join(f"{k}*{v}" for k, v in unseen.most_common(12)) or "-", sep="\t")
for x in own: print(x)
PY
}
# 印出正被 rebase 或 bisect 用著的分支（那棵樹是分離 HEAD，worktree list 看不出來）
busy() {
  local c d f; c=$(G rev-parse --path-format=absolute --git-common-dir) || return 1
  for d in "$c" "$c"/worktrees/*; do
    [ -d "$d" ] || continue
    for f in rebase-merge/head-name rebase-apply/head-name rebase-merge/update-refs BISECT_START; do
      [ ! -e "$d/$f" ] || { sed 's:^refs/heads/::' "$d/$f" && echo; } || return 1
    done
  done
}
rec() { printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -Is)" "$@" >> "$log"; }
if [ $apply = 1 ] && [ ! -s "$log" ]; then printf 'time\tkind\tname\tsha\treason\trestore\tresult\n' >> "$log" || die "寫不了 $log"; fi

rc=0; nyes=0; nno=0
printf 'name\tbranch\thead\tmerged\tdirty\tprocs\tholds\tremote\tverdict\n'
for it in "${items[@]}"; do
  if [ -d "$it" ]; then p=$(cd "$it" && pwd -P); b=$(awk -F'\t' -v p="$p" '$1==p{print $2}' "$tmp/wt"); [ -n "$b" ] || p=
  else b=$it; p=$(awk -F'\t' -v b="$b" '$2==b{print $1}' "$tmp/wt"); fi
  [ -n "$b" ] || { echo "$it: 查不到（不是附加樹）"; rc=1; continue; }
  rem=$(awk -F'\t' -v r="refs/heads/$b" '$2==r{print $1}' "$tmp/remote")
  if [ -n "$p" ]; then head=$(git -C "${p%%$'\n'*}" rev-parse -q --verify HEAD); else head=$(G rev-parse -q --verify "refs/heads/$b"); fi
  [ -n "$head" ] || { echo "$it: 查不到本地分支${rem:+，遠端還在 ${rem:0:12}}"; rc=1; continue; }
  why=(); dirty=-; pr=-; name=$b; : > "$tmp/own"
  prot=0
  case "$b" in master|main|develop|seat/*|"("*) prot=1;; esac
  if [ $prot = 0 ] && [ -n "${SEAT_REAP_PROTECT-}" ]; then
    read -r -d '' -a _pats <<< "$SEAT_REAP_PROTECT" || :
    for _pat in "${_pats[@]}"; do [[ $b == $_pat ]] && { prot=1; break; }; done
  fi
  [ $prot = 0 ] || why+=("protected")
  [ "${b#(}" != "$b" ] || [ "$(awk -F'\t' -v b="$b" '$2==b' "$tmp/wt" | wc -l)" -le 1 ] || why+=("branch-in-many-trees")
  if ! busy > "$tmp/busy"; then why+=("busy-check-failed"); elif grep -qxF -- "$b" "$tmp/busy"; then why+=("branch-busy"); fi
  G merge-base --is-ancestor "$head" "$target" 2>/dev/null && merged=yes || { merged=NO; why+=("unmerged"); }
  if [ -n "$p" ] && [ -d "$p" ]; then
    name=$(basename "$p")
    [ "$p" != "$main" ] || why+=("main-worktree")
    [ "$(awk -F'\t' -v p="$p" '$1==p{print $3}' "$tmp/wt")" = - ] || why+=("locked")
    if git -C "$p" status --porcelain --untracked-files=all --ignored > "$tmp/st" 2>/dev/null; then
      dirty=$(grep -vc '^!!' "$tmp/st"); [ "$dirty" = 0 ] || why+=("dirty")
      # 被忽略的檔會跟著樹消失；只有快取和建置產物可以
      ign=$(grep '^!!' "$tmp/st" | grep -cvE '^!! (.*/)?(__pycache__|\.pytest_cache|node_modules|target)/|\.pyc$|^!! \.autopilot-worktree(\.lock)?$')
      [ "$ign" = 0 ] || why+=("ignored:$ign")
    else dirty='?'; why+=("status-failed"); fi
    if procs "$p" > "$tmp/pr" && IFS=$'\t' read -r pr un nd who < "$tmp/pr" && [ -n "${who:-}" ]; then
      tail -n +2 "$tmp/pr" > "$tmp/own"
      [ "$pr" = 0 ] || why+=("procs")
      [ "$nd" = 0 ] || why+=("no-proc-data")
      # 已合併且乾淨的樹：讀不到的行程不擋（procs／no-proc-data／proc-check-failed 仍擋）
      if ! { [ "$merged" = yes ] && [ "$dirty" = 0 ]; }; then
        [ "$un" = 0 ] || [ $unseen_ok = 1 ] || why+=("unseen-other")
        left=$(awk -F'\t' -v ok="$ownok" 'index(ok, "," $1 ",") == 0' "$tmp/own" | wc -l)
        [ "$left" = 0 ] || why+=("unseen-own:$left")
      fi
    else pr='?'; un='?'; who='?'; why+=("proc-check-failed"); fi
  elif [ -n "$p" ]; then why+=("tree-missing"); else un=0; who=-; fi
  hn=未查
  if [ ${#holds[@]} -gt 0 ]; then
    hn=$(cat "$tmp"/hold.* | grep -cF -e "${p:-$b}" -e "$name" -e "$b"); [ "$hn" = 0 ] || why+=("holds:$hn")
    [ ! -e "$tmp/holdfail" ] || why+=("hold-lookup-failed")
  fi
  if [ -e "$tmp/remotefail" ]; then rem='?'; why+=("remote-lookup-failed")
  elif [ -n "$rem" ] && [ "$rem" != "$head" ]; then why+=("remote-differs"); fi
  v=可收; [ ${#why[@]} -eq 0 ] || v="不收:$(IFS=,; echo "${why[*]}")"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$b" "${head:0:8}" "$merged" "$dirty" "$pr" "$hn" "$([ -n "$rem" ] && echo "${rem:0:8}" || echo -)" "$v"
  # 只差「讀不到的行程」要人看時才列清單
  if [ "$who" != - ] && [[ $v =~ ^(可收|不收:(unseen-other)?,?(unseen-own:[0-9]+)?)$ ]]; then
    echo "  讀不到的行程：別的帳號 $un 個，自己帳號 $(wc -l < "$tmp/own") 個（$who）。自己帳號的先逐一看過，再用 --accept-own-pid 指定："
    sed 's/^/    /' "$tmp/own"
  fi
  if [ "$v" != 可收 ]; then nno=$((nno+1)); [ $apply = 0 ] || rc=1; continue; fi
  nyes=$((nyes+1)); [ $apply = 1 ] || continue

  kind=branch; rest="git -C $repo branch $b $head"
  [ -z "$p" ] || { kind=worktree; rest="$rest && git -C $repo worktree add $p $b"; }
  [ -z "$rem" ] || rest="$rest && git -C $repo push $remote $head:refs/heads/$b"
  rec $kind "${p:-$b}" "$head" "merged into $target; unseen-other=$un $who; own=$(tr '\t\n' ' ,' < "$tmp/own"); holds=$hn" "$rest" planned || die "寫不了紀錄，沒刪"
  res=removed
  if [ -n "$p" ] && ! G worktree remove "$p"; then res=worktree-failed
  # 帶舊值刪：檢查之後若有新提交，這裡會拒絕，分支留著
  elif ! G update-ref -d "refs/heads/$b" "$head"; then res=branch-failed
  # 查完到刪之間別人 checkout 了它：把分支放回去
  # 查不到就把分支放回去並停在這裡，遠端分支留著
  elif ! wl=$(G worktree list --porcelain); then G update-ref "refs/heads/$b" "$head" ""; res=checkout-check-failed
  elif grep -qxF "branch refs/heads/$b" <<<"$wl"; then G update-ref "refs/heads/$b" "$head" ""; res=branch-checked-out
  elif [ -n "$rem" ] && ! G push -q --force-with-lease="refs/heads/$b:$head" "$remote" ":refs/heads/$b"; then res=remote-failed
  elif { [ -n "$p" ] && [ -e "$p" ]; } || G rev-parse -q --verify "refs/heads/$b" >/dev/null; then res=incomplete
  elif ! left=$(G ls-remote --heads "$remote" "refs/heads/$b"); then res=readback-failed
  elif [ -n "$left" ]; then res=incomplete; fi
  rec $kind "${p:-$b}" "$head" - - $res || rc=1
  [ $res = removed ] || rc=1
  echo "  讀回 $name: $res"
done
echo "合計 可收=$nyes 不收=$nno $([ $apply = 1 ] && echo 套用 || echo 空跑)"
exit $rc
