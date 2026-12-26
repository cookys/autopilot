#!/usr/bin/env python3
"""自動合併的判定（只判不動）。單 01MAKP7V4X40WFAHKSXPHECZT1。
用法：
  auto-land-gate.py judge <clone> <底40> <頭40> <review.json> <rows|-> [和主線併好的提交40] → 印「併」或「留：原因」，結束碼 0／3
  auto-land-gate.py replay <clone> <起 ISO 時間> <審查紀錄根目錄>       → 已合併的逐次重放，印 tsv
預設留下。先看範圍：每個檔都要是 evals/、測試檔、不是規則的說明文件或 CHANGELOG.md，有一個不是就留。
範圍內再看四類（刪除、守門、憑證、換版）、審查 SHIP-AS-IS 而且審的就是頭、受影響的測試在隔離裡全綠。
看不懂、讀不到、缺檔，一律留。和主線有沒有衝突由呼叫端判。"""
import glob, io, json, re, subprocess, sys, tarfile

# 範圍內的檔，路徑沾到這些也留。
PATHS = [
    ('守門', re.compile(r'^hooks/(?!tests/)(?!.*\.test\.)|guard|gate|deny|redline|sandbox|isolat|permission|exempt|contract|approve|allow|whitelist|outbound|rule|policy|capabilit', re.I)),
    ('憑證', re.compile(r'secret|cred|token|auth|login|broker|account|safe-inspect|redact|leak|pii', re.I)),
    ('刪除', re.compile(r'delete|reap|prune|residue|sweep|collapse|cleanup|trash|orphan|remov|evict|retention|clean', re.I)),
    ('換版', re.compile(r'rollout|train|pin|dev-update|dev-setup|sync-version|live-checkout|land-|ticket-run|merge|version|release|upgrade|install', re.I)),
]
# 改到的程式行（加的、刪的都看）有這些動作也留。
CODE = [
    ('刪除', re.compile(r'\brm\b|rmSync|rimraf|\btruncate|\bshred\b|rmdir|unlink|rmtree|os\.remove|worktree\s+(remove|prune)|branch\s+-[dD]\b|update-ref\s+-d|-delete\b|DROP\s|TRUNCATE\s|reset\s+--hard|git\s+clean')),
    ('停行程', re.compile(r'\bp?kill(all)?\b|process\.kill|os\.kill|killpg|killSignal|SIGKILL|SIGTERM')),
    ('守門', re.compile(r'permissionDecision|["\']deny["\']|["\']block["\']|process\.exit\(2\)')),
    ('憑證', re.compile(r'\.credentials|API_KEY|AUTH_TOKEN|_SECRET|PASSWORD', re.I)),
    ('推送', re.compile(r'git\s+push|--force\b')),
]
KILL = CODE[1][1]
MIRROR = re.compile(r'^platforms/[^/]+/plugin/')
TEST = re.compile(r'(^|/)(tests?|__tests__)/|\.test\.(js|sh)$')
RUN = re.compile(r'\.test\.(js|sh)$')   # 測試佇列只跑這兩種；測試目錄裡的其他檔沒人單獨跑過，就留
NOTRUN = re.compile(r'\.test\.[^/]+$|(^|/)test_[^/]+\.py$')
DOC = re.compile(r'\.md$|^docs/.*\.txt$')
RULES = re.compile(r'(^|/)(CLAUDE|AGENTS|SKILL)\.md$|^(agents|skills|references|profiles|commands|project-config-template)/|(^|/)\.', re.I)


def git(c, *a):
    return subprocess.run(['git', '-c', 'core.quotePath=true', '-C', c, *a], capture_output=True, text=True, errors='replace', check=True).stdout


def kind(f):
    """範圍：回 log、test、doc、evals，認不出來回 None。"""
    if f.startswith('"'):   # git 替特殊字元的檔名加了引號，後面的比對都對不準
        return None
    f = MIRROR.sub('', f)
    if f.startswith('platforms/'):
        return None
    if f == 'CHANGELOG.md':
        return 'log'
    if RULES.search(f):
        return None
    if RUN.search(f):
        return 'test'
    if TEST.search(f) or NOTRUN.search(f):
        return None
    if f.startswith('evals/'):
        return 'evals'
    return 'doc' if DOC.search(f) else None


CACHE = {}


def loaded_by_hooks(c, sha):
    """hooks/ 正式檔直接或間接載入的檔：js 看 require／import，json 看讀檔，sh 看 source。只是叫起來跑的腳本不算。"""
    if sha in CACHE:
        return CACHE[sha]
    raw = subprocess.run(['git', '-C', c, 'archive', sha, 'hooks', 'scripts', 'mods'],capture_output=True, check=True).stdout
    text = {}
    with tarfile.open(fileobj=io.BytesIO(raw)) as t:
        for m in t:
            if m.isfile() and re.search(r'\.(js|mjs|sh|json)$', m.name) and not TEST.search(m.name):
                text[m.name] = '' if m.name.endswith('.json') else t.extractfile(m).read().decode('utf-8', 'replace')
    by = {}
    for f in text:
        b = f.rsplit('/', 1)[-1]
        by.setdefault(b, []).append(f)
        if b.endswith(('.js', '.mjs')):
            by.setdefault(b.rsplit('.', 1)[0], []).append(f)
    js = re.compile(r'(?:\brequire|\bimport|\bfrom|readFileSync|path\.join|path\.resolve|loadLib|tryRequire)\b[^\n]*')
    sh = re.compile(r'(?:^|[\n;&|({]\s*)(?:source|\.)\s+[^\n;&|]*')
    seen, done, todo = set(), set(), [f for f in text if f.startswith('hooks/')]
    while todo:
        f = todo.pop()
        if f in seen:
            continue
        seen.add(f)
        isjs = f.endswith(('.js', '.mjs'))
        for m in (js if isjs else sh).findall(text[f]):
            for w in re.findall(r'[A-Za-z0-9_.-]+', m):
                if (w, isjs) not in done:
                    done.add((w, isjs))
                    todo += [x for x in by.get(w, []) if x.endswith('.sh') != isjs]
    # evals/ 的檔名重複太多，不照檔名比，只看這些檔的內文有沒有寫到它的完整路徑。
    # 'evals', 'x.js' 這種分段寫的先接成一條；沒寫副檔名的，比對時也去掉副檔名。
    body = re.sub(r'["\']\s*,\s*["\']', '/', '\n'.join(text[f] for f in seen))
    CACHE[sha] = seen | {x.rstrip('./') for x in re.findall(r'evals/[A-Za-z0-9_./-]+', body)}
    return CACHE[sha]


def blob(c, sha, f):
    """檔案的類型、權限和內容編號；沒有這個檔就回空字串。"""
    return git(c, 'ls-tree', sha, '--', ':(literal)' + f).split('\t')[0]


def changed_lines(c, base, head, f):
    """這個檔加的、刪的行；git 說是二進位就回 None。"""
    d = git(c, 'diff', '--no-renames', '--no-ext-diff', '--no-textconv', '-U0', base, head, '--', ':(literal)' + f).split('\n')
    if any(l.startswith('Binary files ') for l in d):
        return None
    start = next((i for i, l in enumerate(d) if l.startswith('@@ ')), len(d))
    return [(l[0], l[1:]) for l in d[start:] if l[:1] in ('+', '-')]


def scope(c, base, head, merged=None):
    """回 (原因清單, 檔案清單)。merged：和主線併好的提交，主線新加的載入也要算。"""
    why, files = [], []
    st = [l.split('\t', 1) for l in git(c, 'diff', '--raw', '--no-renames', base, head).split('\n') if l]
    if not st:
        return ['沒有差異'], []
    hooked = None
    for meta, f in st:
        files.append(f)
        _, mode, _, _, s = meta.split()
        k = kind(f)
        if k is None:
            why.append(f'不在可自動併的範圍 {f}')
            continue
        if s == 'D':
            why.append(f'刪檔 {f}')
        elif mode not in ('100644', '100755'):
            why.append(f'不是一般檔 {f}')
        bare = MIRROR.sub('', f)
        if bare != f and s != 'D' and blob(c, head, f) != blob(c, head, bare):
            why.append(f'鏡像和本尊不同 {f}')
        if k in ('test', 'evals'):
            if hooked is None:
                hooked = set().union(*(loaded_by_hooks(c, x) for x in (base, head, merged) if x))
            stem = re.sub(r'\.[A-Za-z0-9]+$', '', bare)
            if {bare, stem, re.sub(r'/index$', '', stem)} & hooked:
                why.append(f'守門會載入 {f}')
        if k != 'log' and not (k == 'doc' and bare.rsplit('/', 1)[-1] == 'README.md'):
            why += [f'{name} {f}' for name, rx in PATHS if rx.search(bare)][:1]
        if k in ('log', 'doc'):
            continue
        lines = changed_lines(c, base, head, f)
        if lines is None:
            why.append(f'二進位檔 {f}')
            continue
        for sign, body in lines:
            if k == 'test':
                if sign == '-' and re.search(r'\bassert|check_|expect\(', body):
                    why.append(f'測試拿掉斷言 {f}')
                if sign == '+' and re.search(r'\bskip\b', body, re.I):
                    why.append(f'測試加 skip {f}')
                if sign == '+' and KILL.search(body):
                    why.append(f'停行程動作 {f}')
            else:
                why += [f'{name}動作 {f}' for name, rx in CODE if rx.search(body)]
    return list(dict.fromkeys(why)), files


def review(path, head):
    try:
        d = json.load(open(path))
    except (OSError, ValueError) as e:
        return [f'審查紀錄讀不到（{type(e).__name__}）']
    w = []
    if d.get('verdict') != 'SHIP-AS-IS':
        w.append(f"審查結論 {d.get('verdict')}")
    if d.get('head_sha') != head:
        w.append('審的不是這個提交')
    return w


def tests(rows, need):
    """rows 每行：<測試> <new|base> rc=<碼> <秒>s fails=<數> skips=<數>。need：一定要跑到的測試。
    紅的一律留：舊版也紅時，只看數字分不出是不是同一個原因。"""
    try:
        r = [l.split() for l in open(rows) if l.strip()]
        new, old = {}, {}
        for x in r:
            {'new': new, 'base': old}[x[1]][x[0]] = (x[2], int(re.fullmatch(r'fails=(\d+)', x[4]).group(1)), int(re.fullmatch(r'skips=(\d+)', x[5]).group(1)))
    except (OSError, ValueError, LookupError, AttributeError):
        return ['測試結果讀不到或看不懂']
    w = [] if new else ['測試結果是空的']
    w += [f'沒跑到 {t}' for t in need if t not in new]
    for t, (rc, fails, skips) in new.items():
        if rc != 'rc=0' or fails:
            w.append(f'測試沒全綠 {t} {rc}')
        elif skips > (old[t][2] if t in old else 0):
            w.append(f'跳過變多 {t}')
    return w


def main():
    a = sys.argv[1:]
    if len(a) in (6, 7) and a[0] == 'judge':
        _, c, base, head, rj, rows = a[:6]
        why, files = scope(c, base, head, *a[6:])
        why += review(rj, head)
        if rows != '-':
            why += tests(rows, sorted({MIRROR.sub('', f) for f in files if RUN.search(f)}))
        else:
            why.append('沒有測試結果')
        print('留：' + '；'.join(why[:12]) if why else '併')
        return 3 if why else 0
    if len(a) == 4 and a[0] == 'replay':
        _, c, since, root = a
        seen = {}
        for f in glob.glob(glob.escape(root) + '/review-*/*.json'):
            if not f.endswith(('/review.json', '/land.json')):
                continue
            try:
                d = json.load(open(f))
            except (OSError, ValueError):
                continue
            if isinstance(d, dict) and d.get('verdict') == 'SHIP-AS-IS' and d.get('head_sha'):
                seen.setdefault(d['head_sha'], f)
        print('提交\t時間\t結果\t原因\t審查紀錄\t標題')
        for l in git(c, 'log', '--first-parent', '--merges', '--reverse', f'--since={since}', '--format=%H%x09%cd%x09%s', '--date=format:%H:%M', 'origin/develop').splitlines():
            h, t, s = l.split('\t', 2)
            why, _ = scope(c, h + '^1', h)
            tip = git(c, 'rev-parse', h + '^2').strip()
            if tip not in seen:
                why.append('找不到這個提交的 SHIP 紀錄')
            print('\t'.join([h[:9], t, '留下' if why else '會併', '；'.join(why[:6]) + (f'…共{len(why)}項' if len(why) > 6 else ''), seen.get(tip, '-').replace(root + '/', ''), s[:70]]))
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main())
