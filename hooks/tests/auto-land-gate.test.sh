#!/usr/bin/env bash
# 自動合併的判定：範圍外、四類、認不出來的都要「留」；範圍內、審過、測試全綠才「併」。
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
. "$HERE/lib.sh"

python3 -I - "$ROOT" "$TEST_TMP" <<'PY'
import json, os, subprocess, sys
root, tmp = sys.argv[1:]
gate = root + '/scripts/auto-land-gate.py'
t = tmp + '/repo'
env = {**os.environ, 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_NOSYSTEM': '1'}

def git(*a):
    return subprocess.run(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', t, *a], check=True, capture_output=True, text=True, env=env).stdout.strip()

SEED = {'hooks/seed.js': "require('../evals/loaded.js');\nrequire('../evals/short');\nrequire('../evals/pack');\nload(path.join(root, 'evals', 'parts.js'));\n", 'scripts/seed.js': '//\n', 'mods/seed.js': '//\n', 'evals/loaded.js': '//\n',
        'evals/run.js': 'old();\n', 'hooks/tests/a.test.sh': 'assert_eq 1 1 "keep"\necho x\n', 'docs/a.md': 'a\n', 'CHANGELOG.md': '# c\n'}
os.makedirs(t)
git('init', '-q')
for f, body in SEED.items():
    os.makedirs(os.path.dirname(f'{t}/{f}') or t, exist_ok=True)
    open(f'{t}/{f}', 'w').write(body)
git('add', '-A')
git('commit', '-qm', 'base')
base = git('rev-parse', 'HEAD')

def judge(change, verdict='SHIP-AS-IS', other_head=False, rows='hooks/tests/z.test.sh new rc=0 1s fails=0 skips=0\n', merged=()):
    git('checkout', '-q', '-f', '-B', 'c', base)
    git('clean', '-fdq')
    change()
    git('add', '-A')
    git('commit', '-qm', 'c')
    head = git('rev-parse', 'HEAD')
    json.dump({'verdict': verdict, 'head_sha': base if other_head else head}, open(tmp + '/r.json', 'w'))
    if rows is None:
        path = tmp + '/no-rows'
    else:
        path = tmp + '/rows'
        open(path, 'w').write(rows)
    p = subprocess.run([sys.executable, '-I', gate, 'judge', t, base, head, tmp + '/r.json', path, *merged], capture_output=True, text=True, env=env)
    return p.returncode, p.stdout.strip() or p.stderr.strip()[-200:]

def put(f, body, mode='w'):
    def go():
        os.makedirs(os.path.dirname(f'{t}/{f}') or t, exist_ok=True)
        open(f'{t}/{f}', mode).write(body)
    return go

bad = []
def want(label, change, keep, **k):
    """keep：'' 代表要併；否則原因裡要出現這段字。"""
    rc, out = judge(change, **k)
    ok = (rc == 0 and out == '併') if not keep else (rc == 3 and out.startswith('留：') and keep in out)
    if not ok:
        bad.append(f'{label}: want {keep or "併"!r}, got rc={rc} {out[:160]}')

R = 'r' + 'm'
OUT = '不在可自動併的範圍'
# 併
want('evals 一般改動', put('evals/run.js', 'new();\n'), '')
want('說明文件', put('docs/a.md', f'b {R} -rf 只是說明\n'), '')
want('hooks/README.md', put('hooks/README.md', 'two\n'), '')
want('更新紀錄', put('CHANGELOG.md', '# c\n- a\n'), '')
want('加測試', put('hooks/tests/new.test.sh', 'assert_eq 1 1 x\n'), '', rows='hooks/tests/new.test.sh new rc=0 1s fails=0 skips=0\n')
want('像 rm 的字不算', put('evals/run.js', 'const norm = arm(form); perform(rmse);\n'), '')
# 範圍外
for f in ('scripts/x.js', 'hooks/x.js', 'mods/x.ts', 'src/a.py', 'package.json', '.gitattributes', '.github/workflows/a.yml', 'agents/a.md', 'skills/a/b.md',
          'references/a.md', 'platforms/codex/plugin/skills/a/b.md', 'platforms/codex/plugin/scripts/x.js', 'CLAUDE.md', 'docs/CLAUDE.md', 'evals/a/SKILL.md',
          'hooks/tests/中文.test.sh', 'skills/a/tests/範例.md', '.claude/a.md', 'profiles/a.md', 'scripts/list.txt', 'unknown', 'evals-other/a.js', 'evals/壞.js', 'evals/test_a.py', 'hooks/tests/a.test.mjs', 'scripts/a.test.py', 'mods/a.test.ts', 'hooks/tests/lib.sh', 'hooks/tests/foo_test.sh', 'scripts/tests/foo_test.py', 'scripts/tests/foo.spec.js',
          'platforms/codex/skills/a.md', 'platforms/codex/a.md'):
    want('範圍外 ' + f, put(f, 'x\n'), OUT)
want('範圍內外混在一起', lambda: (put('docs/a.md', 'b\n')(), put('scripts/x.js', 'x\n')()), OUT)
# 鏡像
MR = 'platforms/codex/plugin/evals/run.js'
want('只改鏡像', put(MR, 'new();\n'), '鏡像和本尊不同')
want('鏡像沒有本尊', put('platforms/codex/plugin/evals/only.js', 'new();\n'), '鏡像和本尊不同')
want('鏡像和本尊一起改', lambda: (put('evals/run.js', 'new();\n')(), put(MR, 'new();\n')()), '')
want('鏡像的測試要跑本尊', lambda: [put(p + 'hooks/tests/new.test.sh', 'assert_eq 1 1 x\n')() for p in ('', 'platforms/codex/plugin/')], '沒跑到 hooks/tests/new.test.sh')
# 刪除動作的各種寫法
for body in (f'{R} "$f"', f'{R} $x', f'{R} -rf "$d"', f'\\{R} "$f"', f'/bin/{R} x', f'await fs.{R}(p);', f'await fsp.{R}(p);', f'fs.{R}Sync(p);', 'rimraf(dir);',
             f'spawnSync("{R}", [p]);', 'fs.unlink(p, cb);', f'find "$d" -name x -exec {R} {{}} +', 'find "$d" -name x -delete', f'ls | xargs {R}',
             f'ls | xargs -0 -n1 {R} -f', 'shutil.rmtree(p)', 'os.remove(p)', 'os.rmdir(p)', 'truncate -s 0 "$f"', 'shred "$f"'):
    want('刪除 ' + body, put('evals/run.js', body + '\n'), '刪除動作')
want('以 ++ 開頭的行也要看', put('evals/run.js', f'++ {R} x\n'), '刪除動作')
# 測試檔
want('測試檔名沾到四類', put('hooks/tests/reap-x.test.sh', 'assert_eq 1 1 x\n'), '刪除 hooks/tests/reap-x.test.sh')
want('測試檔名沾到守門', put('hooks/tests/a-guard.test.sh', 'assert_eq 1 1 x\n'), '守門 hooks/tests/a-guard.test.sh')
for body in ('pkill -f x', 'killall x', 'process.kill(1)', 'kill "$p"', 'os.killpg(g, 9)'):
    want('測試停行程 ' + body, put('hooks/tests/a.test.sh', SEED['hooks/tests/a.test.sh'] + body + '\n'), '停行程動作')
want('測試拿掉斷言', put('hooks/tests/a.test.sh', 'echo x\n'), '測試拿掉斷言')
want('測試加 skip', put('hooks/tests/a.test.sh', SEED['hooks/tests/a.test.sh'] + 'skip "x"\n'), '測試加 skip')
# 其他認不出來的
want('守門會載入 evals 檔', put('evals/loaded.js', 'x();\n'), '守門會載入')
want('守門載入時沒寫副檔名', put('evals/short.js', 'x();\n'), '守門會載入')
want('守門分段寫路徑', put('evals/parts.js', 'x();\n'), '守門會載入')
want('守門載入整個目錄', put('evals/pack/index.js', 'x();\n'), '守門會載入')
put('hooks/late.js', "require('../evals/run.js');\n")()
git('add', '-A')
git('commit', '-qm', 'late')
LATE = git('rev-parse', 'HEAD')
want('主線後來才載入', put('evals/run.js', 'new();\n'), '守門會載入', merged=(LATE,))
want('刪檔', lambda: os.remove(t + '/docs/a.md'), '刪檔')
want('連結', lambda: os.symlink('../scripts/seed.js', t + '/evals/link.js'), '不是一般檔')
want('二進位', put('evals/a.bin', b'\0\1\2', 'wb'), '二進位檔')
# 審查與測試結果
E = put('evals/run.js', 'new();\n')
want('審查沒過', E, '審查結論', verdict='FIX-THEN-SHIP')
want('審的是別的提交', E, '審的不是這個提交', other_head=True)
want('沒有測試結果檔', E, '測試結果讀不到', rows=None)
want('測試結果是空的', E, '測試結果是空的', rows='')
want('測試結果看不懂', E, '測試結果讀不到', rows='x new rc=0\n')
want('新紅', E, '沒全綠', rows='a new rc=1 1s fails=1 skips=0\na base rc=0 1s fails=0 skips=0\n')
want('新舊同紅也留', E, '沒全綠', rows='a new rc=1 1s fails=2 skips=0\na base rc=1 1s fails=2 skips=0\n')
want('提早中斷所以紅得比較少', E, '沒全綠', rows='a new rc=1 1s fails=1 skips=0\na base rc=1 1s fails=2 skips=0\n')
want('有失敗卻回 0', E, '沒全綠', rows='a new rc=0 1s fails=1 skips=0\n')
want('逾時', E, '沒全綠', rows='a new rc=124 1s fails=0 skips=0\n')
want('跳過變多', E, '跳過變多', rows='a new rc=0 1s fails=0 skips=3\na base rc=0 1s fails=0 skips=0\n')
want('新測試有跳過', E, '跳過變多', rows='a new rc=0 1s fails=0 skips=1\n')
want('跳過一樣多', E, '', rows='a new rc=0 1s fails=0 skips=2\na base rc=0 1s fails=0 skips=2\n')
want('舊紅修好', E, '', rows='a new rc=0 1s fails=0 skips=0\na base rc=1 1s fails=2 skips=0\n')
want('改到的測試沒跑', put('hooks/tests/new.test.sh', 'assert_eq 1 1 x\n'), '沒跑到')
print('\n'.join(bad))
sys.exit(bool(bad))
PY
assert_eq "$?" 0 "auto-land gate cases"

# 不是主線提交裡的那一份就不跑，也不能碰分支。
land="$TEST_TMP/root"; K="$land/tmp/ap-lane/k"; mkdir -p "$land/tools/evidence" "$K"
g() { git -C "$K" -c user.name=t -c user.email=t@example.com "$@"; }
g init -q -b develop && mkdir "$K/scripts" && cp "$ROOT"/scripts/auto-land*.py "$K/scripts/" && g add -A && g commit -qm base
git clone -q --bare "$K" "$TEST_TMP/origin.git" && g remote add origin "$TEST_TMP/origin.git"
good="$(g rev-parse HEAD)"; echo '# x' >> "$K/scripts/auto-land-gate.py"; g commit -qam other; other="$(g rev-parse HEAD)"
al() { python3 -I "$ROOT/scripts/auto-land.py" --root "$land" --self "$1" abc k develop 01MAKP7V4X40WFAHKSXPHECZT1 "$land/r.json" t; }
out="$(al "$other")"; assert_eq "$?" 3 "unpublished --self is refused"
assert_contains "$out" "不是 develop 上的提交" "unpublished --self names the reason"
g push -q origin develop
out="$(al "$other")"; assert_eq "$?" 3 "a copy that differs from the commit is refused"
assert_contains "$out" "auto-land-gate.py 和主線提交裡的不同" "differing copy names the file"
out="$(al "$good")"; assert_eq "$?" 3 "matching copy goes on to the gate"
assert_contains "$out" "沒有差異" "matching copy reaches the gate"
assert_contains "$(cat "$land/tools/evidence/autoland.log")" "程式 ${good:0:12}" "log records the program commit"

finalize_test
