#!/usr/bin/env python3
"""審過就自動併進 develop。單 01MAKP7V4X40WFAHKSXPHECZT1。
用法：auto-land.py --root <派工根目錄> --self <40碼> <短名> <clone 名> <來源分支> <單號> <review.json 絕對路徑> <一行說明> [--dry]
<派工根目錄> 是本機的派工目錄，要有 tools/{mrg-dev.sh,land-fold.sh,pv-pool4.py} 和 tmp/ap-lane/<clone 名>。
--self 是這支程式所在的主線提交：這支和 auto-land-gate.py 都必須和 origin/develop 上那個提交裡的逐位元組相同，否則不跑。
順序：範圍、四類與審查判定 → 併最新 develop → 受影響測試在隔離裡新舊都跑 → 再判一次 → land-fold 合併推送 → 檢查更新紀錄。
任何一步不成立就停，印「留：原因」，結束碼 3，什麼都沒併。併完印「併了 <40碼>」，結束碼 0。
開關：<根>/tools/auto-land.on 不存在就只演到合併前；合併前一刻會再看一次。退回＝刪掉那個檔。
每次結果連同 --self 記在 <根>/tools/evidence/autoland.log。"""
import argparse, json, os, re, subprocess, sys, time

MAX = 120          # 受影響測試超過這個數就留給主線
ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument('--root', required=True)
ap.add_argument('--self', required=True, dest='me')
ap.add_argument('--dry', action='store_true')
for x in ('name', 'clone', 'branch', 'task', 'review', 'title'):
    ap.add_argument(x)
o = ap.parse_args()
R, name, clone, branch, task, rj, title = o.root, o.name, o.clone, o.branch, o.task, o.review, o.title
if not (re.fullmatch(r'[a-z0-9-]{3,40}', name) and re.fullmatch(r'[A-Za-z0-9._-]+', clone) and re.fullmatch(r'01[0-9A-HJKMNP-TV-Z]{24}', task)
        and re.fullmatch(r'[0-9a-f]{40}', o.me) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._/-]*', branch) and not re.search(r"[\\'\n\t]", title)
        and os.path.isabs(R) and os.path.isabs(rj)):
    sys.exit('參數的格式不對')
HERE = os.path.dirname(os.path.abspath(__file__))
K = f'{R}/tmp/ap-lane/{clone}'
ENV = {k: v for k, v in os.environ.items() if k not in ('TMPDIR', 'CLAUDE_CONFIG_DIR')}


def is_on():
    return os.path.exists(f'{R}/tools/auto-land.on')


dry = o.dry or not is_on()


def sh(*a, env=None, **k):
    return subprocess.run(a, cwd=k.pop('cwd', R), capture_output=True, text=True, errors='replace', env={**ENV, **(env or {})}, **k)


def done(rc, msg):
    with open(f'{R}/tools/evidence/autoland.log', 'a') as f:
        f.write('\t'.join([time.strftime('%FT%T%z'), name, task, '空跑' if dry else '真跑', '程式 ' + o.me[:12], msg.replace('\n', ' ')]) + '\n')
    print(msg)
    sys.exit(rc)


def git(*a):
    p = sh('git', '-C', K, *a)
    if p.returncode:
        done(3, '留：git ' + a[0] + ' 失敗 ' + p.stderr.strip()[-160:])
    return p.stdout.strip()


def judge(rows, *merged):
    p = sh('python3', '-I', HERE + '/auto-land-gate.py', 'judge', K, base, head, rj, rows, *merged)
    out = p.stdout.strip()
    if p.returncode == 0 and out == '併':
        return []
    if p.returncode == 3 and out.startswith('留：') and out[2:]:
        return out[2:].split('；')
    done(3, '留：判定程式沒跑完 ' + p.stderr.strip()[-160:])


git('fetch', '-q', 'origin', 'develop')
if sh('git', '-C', K, 'merge-base', '--is-ancestor', o.me, 'origin/develop').returncode:
    done(3, '留：--self 不是 develop 上的提交')
for f in ('auto-land.py', 'auto-land-gate.py'):
    p = subprocess.run(['git', '-C', K, 'show', f'{o.me}:scripts/{f}'], capture_output=True)
    if p.returncode or p.stdout != open(f'{HERE}/{f}', 'rb').read():
        done(3, f'留：{f} 和主線提交裡的不同')

head, base = git('rev-parse', '--verify', branch + '^{commit}'), git('merge-base', 'origin/develop', branch)
why = [x for x in judge('-') if x != '沒有測試結果']
if why:
    done(3, '留：' + '；'.join(why))

m = sh('bash', 'tools/mrg-dev.sh', clone, branch, f'merge/auto-{name}', task)
g = re.search(r'^H=([0-9a-f]{40}) W=(\S+)$', m.stdout, re.M)
if m.returncode or not g:
    done(3, '留：和 develop 有衝突或合併樹沒建成 ' + (m.stdout + m.stderr).strip()[-200:])
H, W = g.groups()
dev = git('merge-base', H, 'origin/develop')

# 鏡像照本尊的路徑選測試；判定已確認兩份相同。
files = sorted({re.sub(r'^platforms/[^/]+/plugin/', '', f) for f in git('diff', '--name-only', '--no-renames', dev, H).splitlines()} - {'CHANGELOG.md'})
own = [f for f in files if re.search(r'\.test\.(sh|js)$', f) and sh('git', '-C', K, 'cat-file', '-e', f'{H}:{f}').returncode == 0]
prod = [f for f in files if f not in own]
suites = []
if prod:
    a = sh('node', 'scripts/affected-suites.js', '--base', dev, '--fast', '--json', '--files', *prod, cwd=W)
    try:
        d = json.loads(a.stdout[re.search(r'^\{', a.stdout, re.M).start():])   # --fast 會先印幾行文字
    except (ValueError, AttributeError):
        done(3, '留：受影響的測試選不出來 ' + a.stderr.strip()[-160:])
    if a.returncode:
        done(3, f'留：受影響的測試選不出來 rc={a.returncode}')
    if d['mode'] == 'full':
        done(3, '留：受影響的測試選不出來 ' + '；'.join(d['full_reasons'][:3]))
    suites = [s if isinstance(s, str) else s['path'] for s in d['suites'] + d['always_run']]
suites = sorted(set(suites + own))
if not suites or len(suites) > MAX:
    done(3, f'留：受影響的測試 {len(suites)} 支，' + ('沒有測試可證明' if not suites else f'超過 {MAX} 支'))

pool = f'al{name[:12]}{int(time.time()) % 100000}'
sh('python3', 'tools/pv-pool4.py', H, dev, clone, '3', env={'POOL': pool, 'TREE': pool, 'BOTH': '1', 'NT': '3', 'TMO': '1800'}, input='\n'.join(suites) + '\n')
rows = f'{R}/tmp/v10/{pool}-1225-v/rows'
why = judge(rows, H)
got = {l.split()[0] for l in open(rows) if ' new ' in l} if os.path.exists(rows) else set()
why += [f'沒跑到 {s}' for s in suites if s not in got]
if why:
    done(3, '留：' + '；'.join(why[:8]))
if dry:
    done(0, f'會併（沒開或空跑，停在合併前）受影響測試 {len(suites)} 支 H={H}')
if not is_on():
    done(3, f'留：測試期間開關被關掉 H={H}')

model = str(json.load(open(rj)).get('model'))
msg = title + r'\n\n' + f'{model} SHIP-AS-IS；受影響測試 {len(suites)} 支在隔離裡全綠；自動併（程式 {o.me[:12]}）。' + r'\n\nFix-of: ' + task
l = sh('bash', 'tools/land-fold.sh', name, f'merge/auto-{name}', clone, task, rj, head, '1', msg,
       env={'LAND_NEXT': '上線後讀回', 'LAND_KIND': 'try', 'LAND_REVIEWER': ('glm ' if 'GLM' in model else 'qwen ' if 'wen' in model else 'agy ') + model})
git('fetch', '-q', 'origin', 'develop')
if sh('git', '-C', K, 'merge-base', '--is-ancestor', head, 'origin/develop').returncode:
    done(3, '留：合併沒成功 ' + (l.stdout + l.stderr).strip()[-240:])
tip = git('rev-parse', 'origin/develop')
t = git('show', 'origin/develop:CHANGELOG.md')
ln = [x for x in t.split('## Unreleased', 1)[-1].split('\n## ', 1)[0].splitlines() if x.startswith('- ')]
bad = (['殘留衝突記號'] if re.search(r'^(<<<<<<<|=======|>>>>>>>)', t, re.M) else []) + ([f'重複 {len(ln) - len(set(ln))} 段'] if len(ln) != len(set(ln)) else [])
done(0, f'併了 {tip}' + ('；更新紀錄要人修：' + '、'.join(bad) if bad else ''))
