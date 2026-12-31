'use strict';
require('./test-tmp').isolateTmp('cf-');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { loadLookup, run } = require('./cli-find');
const REPO = path.resolve(__dirname, '..', '..');
const BIN = path.join(REPO, 'bin', 'autopilot.js');

function capture(argv, opts = {}) {
  let out = ''; let err = '';
  const rc = run(argv, {
    stdout: { write(s) { out += s; } },
    stderr: { write(s) { err += s; } },
    ...opts,
  });
  return { rc, out, err };
}

test('shipped table format is valid and covers the nine categories', () => {
  const doc = loadLookup(path.join(REPO, 'references', 'lookup-commands.json'));
  assert.deepEqual(doc.categories, ['用量', '等待', '找單', '派工', '審查', '合併', '清工作樹', '跑測試', '換版']);
  for (const c of doc.categories) assert.ok(doc.entries.some((e) => e.category === c), c);
  for (const e of doc.entries) {
    assert.ok(e.want && e.command && e.sees && Array.isArray(e.keywords) && e.keywords.length > 0);
  }
});

test('no args prints the whole table, one screen', () => {
  const { rc, out } = capture([]);
  assert.equal(rc, 0);
  assert.ok(out.includes('fleet usage'));
  // The table grows by data-only rows (nine categories as of 01MAQ031YN7KN6CV80WHQQY7DN);
  // the cap tracks the shipped table's real size — one header line per category plus
  // one line per entry — plus 5, so a row can be added without editing this test.
  const doc = loadLookup(path.join(REPO, 'references', 'lookup-commands.json'));
  const rows = doc.categories.length + doc.entries.length;
  assert.ok(out.split('\n').filter(Boolean).length <= rows + 5,
    `whole-table output exceeded the shipped table size (${rows}) plus 5`);
});

test('blank keyword (empty or whitespace-only) exits 1 with a reason on stderr', () => {
  // Negative control: with the fix removed, run() falls through to the
  // whole-table branch and this goes red (rc 0, table on stdout, no stderr).
  for (const argv of [[''], ['   '], ['', '  ']]) {
    let out = ''; let err = '';
    const rc = run(argv, {
      stdout: { write(s) { out += s; } },
      stderr: { write(s) { err += s; } },
    });
    assert.equal(rc, 1, `argv ${JSON.stringify(argv)} must exit 1`);
    assert.ok(err.trim().length > 0, `argv ${JSON.stringify(argv)} must print a reason on stderr`);
    assert.equal(out, '', `argv ${JSON.stringify(argv)} must not print the table`);
  }
});

test('Chinese and English queries find rows, case-insensitively', () => {
  assert.ok(capture(['用量']).out.includes('fleet usage'));
  assert.ok(capture(['QUOTA']).out.includes('fleet seats --quota'));
  assert.ok(capture(['watch']).out.includes('fleet watch --pid'));
  assert.ok(capture(['找單', '留言']).out.includes('fleet task show'));
});

test('the six added categories are searchable by Chinese category name and English keyword', () => {
  // 01MAQ031YN7KN6CV80WHQQY7DN: 派工／審查／合併／清工作樹／跑測試／換版 each need at
  // least one reachable row. Negative control: deleting a category's rows from the
  // table turns the matching assertion below red (capture prints 沒有登記, rc 1).
  assert.ok(capture(['派工']).out.includes('scripts/dispatch.js'));
  assert.ok(capture(['dispatch', 'resolve']).out.includes('resolve-dispatch'));
  assert.ok(capture(['審查']).out.includes('dispatch-review'));
  assert.ok(capture(['review', 'author']).out.includes('dispatch-author'));
  assert.ok(capture(['合併']).out.includes('land-branch'));
  assert.ok(capture(['merge', 'prune']).out.includes('prune-merged-branch'));
  assert.ok(capture(['清工作樹']).out.includes('repo-residue-sweep'));
  assert.ok(capture(['worktree']).out.includes('reap-dispatch-worktrees'));
  assert.ok(capture(['跑測試']).out.includes('affected-suites'));
  assert.ok(capture(['test', 'suite']).out.includes('post-merge-suite'));
  assert.ok(capture(['換版']).out.includes('preflight-release'));
  assert.ok(capture(['pin', 'canary']).out.includes('ap-pin-fleet'));
});

test('unknown query exits 1 with 沒有登記 and a closest category', () => {
  const { rc, out } = capture(['zzzznotfound']);
  assert.equal(rc, 1);
  assert.ok(out.includes('沒有登記'));
  assert.ok(out.includes('最接近的類別：'));
});

test('every autopilot file path in the table exists', () => {
  const doc = loadLookup(path.join(REPO, 'references', 'lookup-commands.json'));
  const paths = new Set();
  for (const e of doc.entries) {
    if (e.file) paths.add(e.file);
    for (const m of e.command.matchAll(/(?:scripts|references)\/[A-Za-z0-9._/-]+/g)) paths.add(m[0]);
  }
  assert.ok(paths.size > 0);
  for (const p of paths) assert.ok(fs.existsSync(path.join(REPO, p)), p);
});

test('temp-dir fake table is used instead of the shipped one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lookup-'));
  const file = path.join(dir, 'lookup.json');
  fs.writeFileSync(file, JSON.stringify({
    categories: ['用量'],
    entries: [{ category: '用量', want: '假用量', command: 'fake usage', sees: '假', keywords: ['fake'] }],
  }));
  const { rc, out } = capture(['fake'], { lookupPath: file });
  assert.equal(rc, 0);
  assert.ok(out.includes('fake usage'));
  assert.ok(!out.includes('fleet usage'));
});

test('no row is a bare `fleet usage --account` (no value) and no `fleet tasks … --json`', () => {
  const doc = loadLookup(path.join(REPO, 'references', 'lookup-commands.json'));
  for (const e of doc.entries) {
    assert.ok(!/fleet usage --account\s*$/.test(e.command),
      `bare fleet usage --account with no value: ${e.command}`);
    assert.ok(!/fleet tasks\b[^|]*--json/.test(e.command),
      `fleet tasks row must not use --json: ${e.command}`);
  }
});

test('keyword-search row greps fixed strings, not regexes', () => {
  const doc = loadLookup(path.join(REPO, 'references', 'lookup-commands.json'));
  const row = doc.entries.find((e) => e.want === '用關鍵字找單');
  assert.ok(row, 'the keyword-search row exists');
  assert.match(row.command, /grep -F --/, 'keyword must go to grep as a fixed string');
  // Negative control: substitute a regex-metacharacter keyword into the row's
  // grep and run it. Literal mode matches ONLY the literal line; the old bare
  // `grep 'KEYWORD'` also matches 'abc' (regex `.`), so this assertion is red
  // until the row uses `grep -F --`.
  const grepCmd = row.command.slice(row.command.indexOf('|') + 1).trim().replace("'KEYWORD'", 'a.c');
  const r = spawnSync('bash', ['-c', grepCmd], { input: 'abc\na.c\n', encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, 'a.c\n', `keyword matched as regex, not literal: ${r.stdout}`);
});

test('every command in the table is bash-syntax valid and has no angle-bracket placeholders', () => {
  const doc = loadLookup(path.join(REPO, 'references', 'lookup-commands.json'));
  for (const e of doc.entries) {
    assert.ok(!/[<>]/.test(e.command), `angle bracket placeholder in command: ${e.command}`);
    const r = spawnSync('bash', ['-n'], { input: e.command, encoding: 'utf8' });
    assert.equal(r.status, 0, `bash -n failed for: ${e.command}\n${r.stderr}`);
    // Placeholders are single-quoted uppercase tokens, and the sees column says what to substitute.
    for (const m of e.command.matchAll(/'([A-Z][A-Z0-9_:-]*)'/g)) {
      assert.ok(e.sees.includes(`'${m[1]}'`), `sees does not explain substitution for '${m[1]}' in: ${e.command}`);
    }
  }
});

test('command placeholders after a standalone `--` go through sh -c (argv, not shell)', () => {
  // Negative control: with the table reverted to a bare quoted placeholder
  // after `--`, the substituted multi-word command would be passed as ONE
  // argv element (an executable name), and this goes red.
  const doc = loadLookup(path.join(REPO, 'references', 'lookup-commands.json'));
  const rows = doc.entries.filter((e) => /--\s+(?:sh -c )?'(?:CHECK_)?COMMAND'/.test(e.command));
  assert.ok(rows.length >= 3, `expected the until/when rows to carry a command placeholder, got ${rows.length}`);
  for (const e of rows) {
    assert.doesNotMatch(e.command, /(?:^|\s)--\s+'(?:CHECK_)?COMMAND'/,
      `bare quoted command after -- (argv, no shell): ${e.command}`);
    assert.match(e.command, /(?:^|\s)--\s+sh -c '(?:CHECK_)?COMMAND'/,
      `multi-word command must be wrapped in sh -c: ${e.command}`);
  }
  // grep's `--` takes a VALUE (a single argv token), not a command to run,
  // so its quoted placeholder must stay as-is.
  const grepRow = doc.entries.find((e) => e.command.includes("grep -F -- 'KEYWORD'"));
  assert.ok(grepRow, 'grep row keeps its value placeholder');
});

test('printed script/bin paths are absolute and exist when run from another directory', () => {
  const r = spawnSync(process.execPath, [BIN, 'find', 'token'], { encoding: 'utf8', cwd: os.tmpdir() });
  assert.equal(r.status, 0);
  // find prints fields separated by ｜ (U+FF5C); that character is NOT a path
  // character, so both scans below must exclude it — a \s'"-only class would
  // swallow the next field into the match. \b also does not fire between a
  // space and '/', so it cannot anchor a printed path's start either.
  const paths = [...r.stdout.matchAll(/(?:^|[\s'"｜])(?:scripts|bin)\/[A-Za-z0-9._/-]+/g)].map((m) => m[0].trim());
  assert.equal(paths.length, 0, `relative paths leaked from another cwd: ${r.stdout}`);
  const ABS_PATH_RE = /'([^']*?(?:scripts|bin)\/[^']*)'|(?:^|[\s'"｜])(\/[^\s'"｜]*?(?:scripts|bin)\/[^\s'"｜]*)/g;
  const abs = [...r.stdout.matchAll(ABS_PATH_RE)].map((m) => m[1] || m[2]).filter(Boolean);
  assert.ok(abs.length > 0, `no absolute script path printed: ${r.stdout}`);
  for (const p of abs) assert.ok(fs.existsSync(p), `printed path does not exist: ${p}`);
  // Negative control: a path followed directly by the ｜ separator (or by the
  // next field) must extract as the path alone, never path+next field.
  const nc = [...'x｜node /tmp/a/scripts/b.js｜next field'.matchAll(ABS_PATH_RE)].map((m) => m[1] || m[2]).filter(Boolean);
  assert.deepEqual(nc, ['/tmp/a/scripts/b.js']);
  // A path under an install root containing whitespace is single-quoted.
  const { absolutizeCommand } = require('./cli-find');
  assert.equal(absolutizeCommand('node scripts/x.js', '/tmp/with space'), "node '/tmp/with space/scripts/x.js'");
});

test('paths with characters outside the shell-safe set are single-quoted, safe paths stay bare', () => {
  const { absolutizeCommand } = require('./cli-find');
  // Only A-Za-z0-9_./- present: no quoting needed, the path pastes as-is.
  assert.equal(absolutizeCommand('node scripts/x.js', '/tmp/ok-root_1.2/a-b'),
    'node /tmp/ok-root_1.2/a-b/scripts/x.js');
  // Any character outside that set — not just whitespace — forces single quotes.
  assert.equal(absolutizeCommand('node scripts/x.js', '/tmp/with$dollar'),
    "node '/tmp/with$dollar/scripts/x.js'");
  // A literal single quote inside the path is escaped as '\''.
  assert.equal(absolutizeCommand('node scripts/x.js', "/tmp/o'brien"),
    "node '/tmp/o'\\''brien/scripts/x.js'");
});

test('unknown query also prints a next step and still exits 1', () => {
  const { rc, out } = capture(['zzzznotfound']);
  assert.equal(rc, 1);
  assert.ok(out.includes('autopilot find'), 'next step mentions bare autopilot find');
  assert.ok(out.includes('另一種語言'), 'next step suggests another language keyword');
});

test('CLI: find 用量 and unknown query exit codes', () => {
  const ok = spawnSync(process.execPath, [BIN, 'find', '用量'], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /fleet usage/);
  const bad = spawnSync(process.execPath, [BIN, 'find', 'zzzznotfound'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /沒有登記/);
});
