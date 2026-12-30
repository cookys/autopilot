#!/bin/bash
# 用暫存 repo 測 seat-reap.sh 與 seat-ship.sh。用法: bash hooks/tests/seat-tools.test.sh
set -u
. "$(dirname "$0")/lib.sh"
H=$(cd "$(dirname "$0")/../../scripts/seat" && pwd); T=$(cd "$(mktemp -d)" && pwd -P); trap 'kill $(jobs -p) 2>/dev/null; rm -rf "${T:?}"' EXIT
fail=0; n=0; ok() { n=$((n+1)); if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
has() { grep -q -- "$1" <<<"$out"; }
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@x
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
git init -q --bare "$T/o.git"; git init -q -b master "$T/r"; cd "$T/r" || exit 1
git remote add origin "$T/o.git"; echo a > a; git add a; git commit -qm init; git push -q origin master; git fetch -q
git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/master  # 明寫預設主幹，不靠 fetch 的行為
tree() { git worktree add -q -b "$1" "$T/wt-$1" master; git push -q origin "$1"; }   # 已併、乾淨、有遠端
mkunm() { git worktree add -q -b "$1" "$T/wt-$1"; (cd "$T/wt-$1" && echo z > z && git add z && git commit -qm z); }   # 未合併、不推遠端
gone() { [ ! -e "$T/wt-$1" ] && ! git rev-parse -q --verify "refs/heads/$1" >/dev/null && [ -z "$(git ls-remote --heads origin "$1")" ]; }
kept() { [ -d "$T/wt-$1" ] && git rev-parse -q --verify "refs/heads/$1" >/dev/null; }
# 假的行程目錄：預設只有一個不相干、讀得到的行程
fakeproc() { mkdir -p "$1/7/fd"; printf 'Name:\tdemo\nState:\tS (sleeping)\nPPid:\t0\nUid:\t%s\t0\t0\t0\n' "$(id -u)" > "$1/7/status"; printf 'demo\0' > "$1/7/cmdline"; }
fakeproc "$T/proc"; ln -s / "$T/proc/7/cwd"
fakeproc "$T/blind"; echo x > "$T/blind/7/cwd"
export SEAT_PROC_ROOT=$T/proc
fake() { printf '#!/bin/bash\n%s\n' "$2" > "$T/$1"; chmod +x "$T/$1"; }
R="$H/seat-reap.sh --repo $T/r"; A="$R --no-hold-check --log $T/l.tsv --apply"

tree one; tree two; tree dirty; echo x > "$T/wt-dirty/u"
git worktree add -q -b unm "$T/wt-unm"; (cd "$T/wt-unm" && echo z > z && git add z && git commit -qm z)
out=$($R); rc=$?
ok "空跑列出四棵、結束碼 0、沒刪" '[ $rc = 0 ] && [ $(grep -c "^wt-" <<<"$out") = 4 ] && kept one'
ok "已併且乾淨可收" 'grep -P "^wt-one\t.*\t可收$" <<<"$out" >/dev/null'
ok "未追蹤的檔擋下" 'grep -P "^wt-dirty\t.*不收:dirty" <<<"$out" >/dev/null'
ok "沒併的擋下" 'grep -P "^wt-unm\t.*unmerged" <<<"$out" >/dev/null'
git config status.showUntrackedFiles no; out=$($A dirty); ok "設定藏起未追蹤檔也擋得到" 'has dirty && kept dirty'; git config --unset status.showUntrackedFiles
out=$($R master); ok "master 受保護" 'has protected'
git worktree lock "$T/wt-two"; out=$($R two); ok "鎖住的樹空跑就說不收" 'has 不收:locked'; git worktree unlock "$T/wt-two"
tree guard-1; out=$(SEAT_REAP_PROTECT='guard-*' $R guard-1); ok "SEAT_REAP_PROTECT 命中的分支被保留" 'has protected && kept guard-1'
tree multi-1; out=$(SEAT_REAP_PROTECT=$'nope-*\nmulti-*' $R multi-1); ok "SEAT_REAP_PROTECT 第二行的樣式也生效" 'has protected && kept multi-1'

out=$($A 2>&1); rc=$?; ok "第5項 套用不給名稱就停" '[ $rc = 2 ] && has 不可掃全部 && kept one && kept two'
out=$($R --no-hold-check --apply one 2>&1); rc=$?; ok "套用沒給紀錄就停" '[ $rc = 2 ] && kept one'
out=$($R --log "$T/l.tsv" --apply one 2>&1); rc=$?; ok "套用沒給保護單就停" '[ $rc = 2 ] && kept one'
out=$($R --no-hold-check --log "$T/none/l.tsv" --apply one 2>&1); ok "紀錄寫不了就不刪" 'kept one'
out=$(timeout 5 $R --log 2>&1); rc=$?; ok "旗標缺值會停、不會卡住" '[ $rc = 2 ] && has 缺值'

# 第 4 項：保護單只寫分支名（和樹的目錄名不同）
git worktree add -q -b fix/named "$T/other-dir" master
fake fleet 'echo "$3 不要刪 fix/named"'
out=$(FLEET_BIN=$T/fleet $R --hold-task X1 "$T/other-dir"); ok "第4項 保護單只寫分支名也擋" 'has holds:1'
fake fleet "echo \"\$3 不刪 $T/wt-one\""; out=$(FLEET_BIN=$T/fleet $R --hold-task X1 one); ok "保護單寫路徑會擋" 'has holds:1'
fake fleet 'exit 1'; out=$(FLEET_BIN=$T/fleet $R --hold-task X1 --log "$T/l.tsv" --apply one); rc=$?
ok "保護單查不到就不刪" '[ $rc != 0 ] && has hold-lookup-failed && kept one'
fake fleet 'echo nothing'; out=$(FLEET_BIN=$T/fleet $R --hold-task X1 one); ok "保護單回的不是那張單也算查不到" 'has hold-lookup-failed'

# 第 2 項：行程
tree has-grep; (cd "$T/wt-has-grep" && exec sleep 60) & sleep 0.3
out=$(env -u SEAT_PROC_ROOT $A --accept-unseen has-grep); ok "第2項 路徑有 grep 仍看得到行程" 'grep -P "不收:.*\bprocs" <<<"$out" >/dev/null && kept has-grep'
mkunm uone; out=$(SEAT_PROC_ROOT=$T/blind $A uone); rc=$?; ok "第2項 讀不到工作目錄就不刪" '[ $rc != 0 ] && has unseen-own:1 && kept uone'
cp /proc/$$/stat "$T/blind/7/stat"
out=$(SEAT_PROC_ROOT=$T/blind $R one); ok "讀不到的自己帳號行程逐一列出" 'has "自己帳號 1 個" && grep -P "^    7\tdemo\t\d\d-\d\d \d\d:\d\d:\d\d$" <<<"$out" >/dev/null'
mkunm seen; out=$(SEAT_PROC_ROOT=$T/blind $A --accept-unseen seen); rc=$?
ok "--accept-unseen 不放行自己帳號的" '[ $rc != 0 ] && has unseen-own:1 && kept seen'
out=$(SEAT_PROC_ROOT=$T/blind $A --accept-unseen --accept-own-pid 8 seen); ok "指定別的行程號也不放行" 'has unseen-own:1 && kept seen'
out=$(SEAT_PROC_ROOT=$T/blind $A --accept-own-pid 9,7 seen); rc=$?
ok "逐一指定行程號也放行不了未合併的樹" '[ $rc != 0 ] && has unmerged && kept seen'
cp -r "$T/blind" "$T/other"; sed -i 's/^Uid:.*/Uid:\t0\t0\t0\t0/' "$T/other/7/status"
mkunm othr; out=$(SEAT_PROC_ROOT=$T/other $R othr); ok "別的帳號行程也擋未合併的樹" 'has unseen-other && kept othr'
mkunm oth; out=$(SEAT_PROC_ROOT=$T/other $A --accept-unseen oth); rc=$?; ok "--accept-unseen 放行不了未合併的樹" '[ $rc != 0 ] && has unmerged && kept oth'
mkdir "$T/empty"; out=$(SEAT_PROC_ROOT=$T/empty $A --accept-unseen --accept-own-pid 7 one); ok "沒有行程資料一律不放行" 'has no-proc-data && kept one'
out=$(SEAT_PROC_ROOT=/proc $R one 2>&1); rc=$?; ok "正式執行設了 SEAT_PROC_ROOT 就停" '[ $rc = 2 ] && has 只准測試'
printf 'vim\0%s/a\0' "$T/wt-one" > "$T/proc/7/cmdline"; out=$($R one); ok "命令列提到這棵樹算在用" 'has 不收:procs'
printf 'vim\0%s-other/a\0' "$T/wt-one" > "$T/proc/7/cmdline"; out=$($R one); ok "只是名稱開頭相同不算在用" 'has 可收$'

# unseen 反向對照：已合併且乾淨的樹不擋 unseen，未合併或髒樹仍擋
tree exc-own; out=$(SEAT_PROC_ROOT=$T/blind $R exc-own); ok "已合併乾淨加 unseen-own 可收" 'grep -P "^wt-exc-own\t.*\t可收$" <<<"$out" >/dev/null'
out=$(SEAT_PROC_ROOT=$T/blind $A exc-own); rc=$?; ok "已合併乾淨加 unseen-own 套用刪得掉" '[ $rc = 0 ] && gone exc-own'
tree exc-other; out=$(SEAT_PROC_ROOT=$T/other $R exc-other); ok "已合併乾淨加 unseen-other 可收" 'grep -P "^wt-exc-other\t.*\t可收$" <<<"$out" >/dev/null'
tree exc-dirty; echo x > "$T/wt-exc-dirty/u"; out=$(SEAT_PROC_ROOT=$T/blind $R exc-dirty); ok "已合併但髒加 unseen 仍不收" 'has dirty && has unseen-own && kept exc-dirty'
mkunm exc-unm; out=$(SEAT_PROC_ROOT=$T/blind $R exc-unm); ok "未合併乾淨加 unseen 仍不收" 'has unmerged && has unseen-own && kept exc-unm'

# 主幹自動判斷：fixture 是 master+origin/master，不帶 --target 時看 origin/HEAD、退 origin/develop
out=$($R --target origin/不存在 2>&1); rc=$?; ok "明寫不存在的主幹 rc=2 且含查不到" '[ $rc = 2 ] && has 查不到'
orig_head=$(git symbolic-ref -q refs/remotes/origin/HEAD || true)
git branch develop master; git push -q origin develop; git fetch -q
git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/develop
out=$($R); rc=$?; ok "origin/HEAD 指向 develop 時不帶 --target 也列出樹" '[ $rc = 0 ] && has wt-one'
git symbolic-ref -d refs/remotes/origin/HEAD
out=$($R); rc=$?; ok "沒有 origin/HEAD 時靠 origin/develop 退路" '[ $rc = 0 ] && has wt-one'
git update-ref -d refs/remotes/origin/develop
out=$($R 2>&1); rc=$?; ok "沒有主幹指標 rc=2 且含主幹" '[ $rc = 2 ] && has 主幹'
out=$($R --target origin/master); rc=$?; ok "明寫 origin/master 仍 rc=0" '[ $rc = 0 ] && has wt-one'
if [ -n "$orig_head" ]; then git symbolic-ref refs/remotes/origin/HEAD "$orig_head"; else git symbolic-ref -d refs/remotes/origin/HEAD 2>/dev/null || :; fi
git update-ref -d refs/remotes/origin/develop 2>/dev/null || :; git branch -D develop 2>/dev/null || :

# A：別棵樹停在 rebase 或 bisect（分離 HEAD），它的分支不可刪
busy() { git worktree add -q -b "$1" "$T/busy-$1" master; (cd "$T/busy-$1" && git commit -q --allow-empty -m "$1"); git push -q origin "$1"; }
busy rb1; busy bs1; busy up1
git merge -q --no-edit rb1 bs1 up1 >/dev/null 2>&1; git push -q origin master; git fetch -q
held() { git rev-parse -q --verify "refs/heads/$1" >/dev/null && [ -n "$(git ls-remote --heads origin "$1")" ]; }
(cd "$T/busy-rb1" && git rebase -q --exec false HEAD~1 >/dev/null 2>&1); out=$($A rb1); rc=$?
ok "A 停在 rebase 的分支不刪" '[ $rc != 0 ] && has branch-busy && held rb1'
(cd "$T/busy-bs1" && git bisect start >/dev/null && git checkout -q --detach); out=$($A bs1); rc=$?
ok "A 停在 bisect 的分支不刪" '[ $rc != 0 ] && has branch-busy && held bs1'
git branch -q stacked up1; git push -q origin stacked
(cd "$T/busy-up1" && git commit -q --allow-empty -m top && git rebase -q --update-refs --exec false HEAD~2 >/dev/null 2>&1); out=$($A stacked); rc=$?
ok "A 疊在 rebase 裡一起更新的分支不刪" '[ $rc != 0 ] && has branch-busy && held stacked'

# 第 3 項：遠端查詢失敗（只讓 ls-remote 失敗；第 N 次才失敗用計數檔）
real=$(command -v git)
mkdir "$T/bin"; cat > "$T/bin/git" <<X
#!/bin/bash
for a in "\$@"; do if [ "\$a" = ls-remote ]; then c=\$(cat $T/cnt); echo \$((c+1)) > $T/cnt; [ \$c -ge \$(cat $T/from) ] && exit 128; fi; done
if [ -e $T/late ]; then for a in "\$@"; do if [ "\$a" = update-ref ]; then rm $T/late; $real -C $T/r branch -f one unm; fi; done; fi
if [ -e $T/co ]; then for a in "\$@"; do if [ "\$a" = update-ref ]; then rm $T/co; $real -C $T/r worktree add -q $T/co-wt race; fi; done; fi
if [ -e $T/wlfail ]; then case " \$* " in *" update-ref "*) : > $T/wlnow ;; *" worktree list "*) [ -e $T/wlnow ] && exit 128 ;; esac; fi
exec $real "\$@"
X
chmod +x "$T/bin/git"
echo 0 > "$T/cnt"; echo 0 > "$T/from"; out=$(PATH=$T/bin:$PATH $A one); rc=$?
ok "第3項 遠端查不到就不刪" '[ $rc != 0 ] && has remote-lookup-failed && kept one'
tree rb; echo 0 > "$T/cnt"; echo 1 > "$T/from"; out=$(PATH=$T/bin:$PATH $A rb); rc=$?
ok "第3項 刪後讀回失敗要報失敗" '[ $rc != 0 ] && has readback-failed && ! has removed'

# 第 1 項：檢查之後、刪分支之前多了一個提交
echo 0 > "$T/cnt"; echo 99 > "$T/from"; : > "$T/late"; out=$(PATH=$T/bin:$PATH $A one 2>&1); rc=$?
ok "第1項 檢查後的新提交不會遺失" '[ $rc != 0 ] && has branch-failed && [ "$(git rev-parse one)" = "$(git rev-parse unm)" ] && [ -n "$(git ls-remote --heads origin one)" ]'

# 檢查之後、刪分支之前別人 checkout 了這個分支
tree race; echo 0 > "$T/cnt"; : > "$T/co"; out=$(PATH=$T/bin:$PATH $A race 2>&1); rc=$?
ok "刪分支後發現別人 checkout 就放回去" '[ $rc != 0 ] && has branch-checked-out && [ "$(git -C "$T/co-wt" rev-parse HEAD)" = "$(git rev-parse master)" ] && [ -n "$(git ls-remote --heads origin race)" ]'

tree wlf; echo 0 > "$T/cnt"; : > "$T/wlfail"; out=$(PATH=$T/bin:$PATH $A wlf 2>&1); rc=$?; rm -f "$T/wlfail" "$T/wlnow"
ok "刪後查不了 checkout 就不刪遠端" '[ $rc != 0 ] && has checkout-check-failed && [ "$(git rev-parse wlf)" = "$(git rev-parse master)" ] && [ -n "$(git ls-remote --heads origin wlf)" ]'

echo ign > .git/info/exclude; echo keep > "$T/wt-two/ign"; out=$($A two); ok "有被忽略的檔就不刪" 'has ignored:1 && [ -f $T/wt-two/ign ]'; rm "$T/wt-two/ign"
git push -q -f origin unm:refs/heads/two; out=$($A two); ok "遠端和本地不同就不刪" 'has remote-differs && kept two'; git push -q -f origin two
tree nopush; fake o.git/hooks/pre-receive 'exit 1'; out=$($A nopush 2>&1); rc=$?
out2=$($A nopush 2>&1); rc2=$?; ok "推送失敗和重跑都不回 0" '[ $rc != 0 ] && has remote-failed && [ $rc2 != 0 ] && grep -q 遠端還在 <<<"$out2"'; rm "$T/o.git/hooks/pre-receive"
tree three; out=$($A two three); rc=$?
ok "一次收兩棵，讀回乾淨、結束碼 0" '[ $rc = 0 ] && gone two && gone three'
ok "先記再刪，有還原指令" 'grep -P "wt-two\t" $T/l.tsv | tail -2 | cut -f7 | paste -sd, | grep -qx planned,removed && grep -q "worktree add $T/wt-two two" $T/l.tsv'

git checkout -q -b feat/t; echo n > n; echo m > m; mkdir d; echo q > d/q
S="$H/seat-ship.sh --repo $T/r --task TASK1 -m hello"; none() { [ -z "$(git log --oneline master..HEAD)" ]; }
export SEAT_GIT_NAME=seat--claude   # 明確身分，不靠腳本預設
fake clean 'exit 0'; fake leak 'exit 42'; fake broken 'exit 1'; export GITLEAKS_BIN=$T/clean
out=$($S n); ok "提交工具空跑不提交" 'has 空跑 && none'
out=$($S --apply d 2>&1); rc=$?; ok "第6項 拒收目錄" '[ $rc = 2 ] && has 不收目錄 && none'
out=$($S --apply '*' 2>&1); rc=$?; ok "第6項 拒收萬用字元" '[ $rc = 2 ] && has 萬用字元 && none'
out=$($S --apply $'bad\nname' 2>&1); rc=$?; ok "換行檔名被拒" '[ $rc = 2 ] && has "newline in filename" && none'
out=$(env -u SEAT_GIT_NAME -u SEAT_GIT_EMAIL -u FLEET_ADDRESS $S n 2>&1); rc=$?; ok "沒有提交身分會停" '[ $rc = 2 ] && has 沒有提交身分 && none'
out=$(GITLEAKS_BIN=$T/leak $S --apply n 2>&1); rc=$?; ok "第6項 掃到金鑰就停、退出暫存" '[ $rc = 2 ] && has 疑似金鑰 && none && [ -z "$(git diff --cached --name-only)" ]'
git rm -q --cached a; echo x >> a; out=$(GITLEAKS_BIN=$T/leak $S --apply a 2>&1); ok "掃描失敗保留已暫存的刪除" '[ "$(git diff --cached --name-status)" = "D	a" ]'; git reset -q; git checkout -q -- a
out=$(GITLEAKS_BIN=$T/broken $S --apply n 2>&1); rc=$?; ok "第6項 掃描壞掉就停" '[ $rc = 2 ] && has 沒跑成 && none'
out=$(GITLEAKS_BIN=$T/nothere $S --apply n 2>&1); rc=$?; ok "第6項 沒有掃描工具就停" '[ $rc = 2 ] && none'
printf orig > p1; git add p1; b1=$(git rev-parse ":p1"); printf worktree > p1
out=$(GITLEAKS_BIN=$T/leak $S --apply p1 2>&1); rc=$?
ok "掃描失敗保留原有暫存內容" '[ $rc = 2 ] && has 疑似金鑰 && [ "$(git rev-parse ":p1")" = "$b1" ] && [ "$(cat p1)" = worktree ]'; git reset -q -- p1; rm -f p1
if command -v gitleaks >/dev/null; then
  # 假金鑰，執行時才組出來，檔案裡不留完整字串
  printf 'aws_key = "%s%s"\n' AKIA "$(tr -dc 'A-Z2-7' < /dev/urandom | head -c 16)" > k
  out=$(GITLEAKS_BIN=gitleaks $S --apply k 2>&1); rc=$?; ok "第6項 真的 gitleaks 擋得到假金鑰" '[ $rc = 2 ] && has 疑似金鑰 && none'; rm k
fi
git add m; out=$($S --apply n 2>&1); rc=$?; ok "別人暫存的檔在就停" '[ $rc = 2 ] && has 沒列出的檔 && none'; git reset -q -- m
git rm -q --cached a; cp a mine; git add mine; out=$($S --apply mine 2>&1); rc=$?
ok "B 別人暫存的刪除（改名）不會一起提交" '[ $rc = 2 ] && has 沒列出的檔 && none'; git reset -q; rm mine
printf '#!/bin/bash\necho hook > h1\ngit add h1\n' > .git/hooks/pre-commit; chmod +x .git/hooks/pre-commit
echo seed > h0; out=$($S --apply h0 2>&1); rc=$?
ok "hook 掃描後暫存的內容不推送" '[ $rc = 1 ] && has 沒推送 && [ -n "$(git log --oneline master..HEAD)" ] && [ -z "$(git ls-remote --heads origin feat/t)" ]'
git push -q origin :refs/heads/feat/t 2>/dev/null || :; git reset -q --hard HEAD~1; rm -f .git/hooks/pre-commit h0 h1
printf '#!/bin/bash\necho "${GIT_LITERAL_PATHSPECS-unset}" >> %s\n' "$T/hookenv" | tee .git/hooks/pre-push > .git/hooks/pre-commit; chmod +x .git/hooks/pre-*
out=$(timeout 5 $H/seat-ship.sh --task 2>&1); rc=$?; ok "提交工具缺值會停" '[ $rc = 2 ] && has 缺值'
out=$($S --apply n 2>&1); rc=$?
ok "提交、推送、讀回相符" '[ $rc = 0 ] && has 讀回相符 && [ "$(git rev-parse HEAD)" = "$(git ls-remote --heads origin feat/t | cut -f1)" ]'
ok "身分、結尾、只含列出的檔" '[ "$(git log -1 --format=%an)" = "$SEAT_GIT_NAME" ] && [ "$(git log -1 --format=%ae)" = seat--claude@localhost ] && git log -1 --format=%B | grep -q "^Fleet-Task: TASK1" && [ "$(git log -1 --name-only --format=)" = n ]'
ok "提交和推送的 hook 看不到 GIT_LITERAL_PATHSPECS" '[ "$(sort -u $T/hookenv)" = unset ]'
echo z > 中文.txt; out=$($S --apply 中文.txt 2>&1); rc=$?; ok "中文檔名可以提交" '[ $rc = 0 ] && has 讀回相符'
echo v > fleetid
out=$(env -u SEAT_GIT_NAME -u SEAT_GIT_EMAIL FLEET_ADDRESS="https://fleet.example/seat-qa@host" $S --apply fleetid 2>&1); rc=$?
ok "身分由 FLEET_ADDRESS 推出" '[ $rc = 0 ] && [ "$(git log -1 --format=%an)" = seat-qa ] && [ "$(git log -1 --format=%ae)" = seat-qa@localhost ]'
echo w > cliid
out=$(SEAT_GIT_NAME=envname FLEET_ADDRESS="https://fleet.example/seat-qa@host" $S --name CLI --email cli@x --apply cliid 2>&1); rc=$?
ok "--name/--email 優先於環境變數和 FLEET_ADDRESS" '[ $rc = 0 ] && [ "$(git log -1 --format=%an)" = CLI ] && [ "$(git log -1 --format=%ae)" = cli@x ]'
echo e > emptymail; out=$(SEAT_GIT_EMAIL= $S --apply emptymail 2>&1); rc=$?
ok "空的 SEAT_GIT_EMAIL 回退成 <名>@localhost" '[ $rc = 0 ] && [ "$(git log -1 --format=%ae)" = "${SEAT_GIT_NAME}@localhost" ]'
git checkout -q master; out=$($S --apply m 2>&1); ok "拒絕在 master 上提交" 'has 拒絕'
echo "共 $n 項"
[ "$fail" = 0 ] || fail "seat-tools: $n 項中有失敗"
finalize_test
