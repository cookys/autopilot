#!/bin/bash
# seat-ship.sh — 帶機隊身分提交、推送、讀回遠端編號。預設空跑，加 --apply 才動。
# 用法: seat-ship.sh --task <單號> -m "<訊息>" [--repo DIR] [--name N] [--email E] [--remote origin] [--apply] <檔案...>
# 檔案要一個個列（相對於 --repo），不收目錄和萬用字元；提交前用 gitleaks 掃暫存內容，掃不了就停。
# 不在 master/main/develop 上提交；已有別的檔在暫存區就停。結尾自動加 Fleet-Task 和 Co-Authored-By。
set -u
die() { echo "$*" >&2; exit 2; }
val() { [ $# -ge 2 ] && [ -n "$2" ] && [ "${2#--}" = "$2" ] || die "$1 缺值"; }
repo=.; msg=; task=; remote=origin; apply=0; files=()
SCAN=${GITLEAKS_BIN:-gitleaks}
name=; email=
while [ $# -gt 0 ]; do case $1 in
  --repo) val "$@"; repo=$2; shift 2;; -m) val "$@"; msg=$2; shift 2;; --task) val "$@"; task=$2; shift 2;;
  --remote) val "$@"; remote=$2; shift 2;; --name) val "$@"; name=$2; shift 2;; --email) val "$@"; email=$2; shift 2;;
  --apply) apply=1; shift;; -h|--help) sed -n 2,5p "$0"; exit 0;; -*) die "不認得 $1";; *) files+=("$1"); shift;; esac; done
[ -n "$name" ] || name=${SEAT_GIT_NAME-}
[ -n "$name" ] || { name=${FLEET_ADDRESS-}; name=${name##*/}; name=${name%%@*}; }
[ -n "$name" ] || die "沒有提交身分"
[ -n "$email" ] || email=${SEAT_GIT_EMAIL-${name}@localhost}
[ -n "$msg" ] && [ -n "$task" ] && [ ${#files[@]} -gt 0 ] || die "要 --task、-m 和至少一個檔案"
repo=$(cd "$repo" && pwd -P) || exit 2
G() { git -C "$repo" "$@"; }
# 路徑照字面比對；只給這裡的指令用，不可傳給提交和推送的 hook（會讓 hook 的排除規則失效）
GL() { GIT_LITERAL_PATHSPECS=1 git -C "$repo" -c core.quotePath=false "$@"; }
staged() { GL diff --cached --name-only --no-renames "$@"; }   # 改名要拆成刪除和新增，才看得到別人的刪除
br=$(G symbolic-ref --short HEAD) || die "不在分支上，停"
case $br in master|main|develop) die "拒絕在 $br 上提交推送";; esac
for f in "${files[@]}"; do
  case $f in *$'\n'*) die "newline in filename: $f";; *[\*\?\[]*) die "不收萬用字元：$f";; /*) die "用相對於 --repo 的路徑：$f";; esac
  if [ -L "$repo/$f" ] || [ -f "$repo/$f" ]; then GL add -n -- "$f" >/dev/null || die "加不進去：$f"
  elif [ -e "$repo/$f" ]; then die "不收目錄：$f"
  else GL ls-files --error-unmatch -- "$f" >/dev/null 2>&1 && [ "$(GL ls-files -- "$f")" = "$f" ] || die "沒有這個檔：$f"; fi
done
others=$(staged --relative -- . | grep -vxF -f <(printf '%s\n' "${files[@]}"))
[ "$(staged | wc -l)" = "$(staged --relative -- . | wc -l)" ] || others="$others（--repo 以外也有）"
[ -z "$others" ] || die "暫存區有沒列出的檔，停：$others"
echo "分支 $br  遠端 $remote  身分 $name"; printf '會提交 %s\n' "${files[@]}"
[ $apply = 1 ] || { echo "空跑，沒動。加 --apply 執行"; exit 0; }
snap=$(GL ls-files -s -z -- "${files[@]}" | tr '\0' '\n')   # 這些檔原本的暫存狀態；掃描失敗時原樣還原，只 reset 回 HEAD 會丟掉部分暫存
GL add -- "${files[@]}" || exit 1
G diff --cached --quiet && { echo "沒有變動可提交"; exit 1; }
tree=$(G write-tree) || exit 1
top=$(G rev-parse --show-toplevel)
"$SCAN" git --staged --redact --no-banner --exit-code 42 "$top" >/dev/null 2>&1; src=$?
if [ $src != 0 ]; then
  GL reset -q -- "${files[@]}"
  [ -z "$snap" ] || printf '%s\n' "$snap" | GL update-index --index-info
  [ $src = 42 ] && die "掃到疑似金鑰，沒提交；自己跑 gitleaks git --staged --redact 看位置"
  die "掃描沒跑成（結束碼 $src），沒提交"
fi
[ "$(G write-tree)" = "$tree" ] || die "掃描期間暫存內容變了，沒提交"
body=$(printf '%s\n\nFleet-Task: %s\nCo-Authored-By: Claude Code <noreply@anthropic.com>' "$msg" "$task")
GIT_AUTHOR_NAME=$name GIT_COMMITTER_NAME=$name GIT_AUTHOR_EMAIL=$email GIT_COMMITTER_EMAIL=$email G commit -q -m "$body" || exit 1
sha=$(G rev-parse HEAD)
# pre-commit hook 可能在提交時暫存了掃描過的內容以外的東西；推送前核對提交樹和掃描樹相同
ctree=$(G rev-parse -q --verify 'HEAD^{tree}' 2>/dev/null)
[ "$ctree" = "$tree" ] || { echo "提交樹和掃描樹不符（pre-commit hook 動過暫存？），沒推送；本地提交 $sha 還在"; exit 1; }
G push -q "$remote" "$sha:refs/heads/$br" || { echo "推送失敗，本地提交 $sha 還在"; exit 1; }
got=$(G ls-remote --heads "$remote" "refs/heads/$br" | cut -f1)
[ "$got" = "$sha" ] || { echo "讀回不符 本地 $sha 遠端 ${got:-查不到}"; exit 1; }
echo "讀回相符 $sha"
