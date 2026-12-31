#!/usr/bin/env node
/**
 * check-hook-inventory.js — single source of truth for autopilot's hook tally.
 *
 * Derives the canonical hook inventory from the active-wiring sources:
 *   - hooks/hooks.json                     → ALL wired hooks
 *   - hooks/opt-in-manifest.json (opt_in)  → which wired hooks are OPT-IN
 *                                            (default-off, self-gated via
 *                                            _shared/opt-in.js). default-on = wired
 *                                            MINUS opt-in. As of v2.26.2 every opt-in
 *                                            hook is wired in hooks.json too (the
 *                                            settings.example.json copy-paste route
 *                                            was unusable — ${CLAUDE_PLUGIN_ROOT}
 *                                            never expands in a user's settings.json).
 *   - hooks/*.{js,sh} not wired in hooks.json → disabled/orphaned set (shipped code,
 *                                            wired nowhere; e.g. v2.7.4 disable batch
 *                                            pending upstream stdin fix #6305)
 *
 * Two modes:
 *   (default)  print the derived tally + per-tier membership. This is the
 *              REGENERATION ORACLE — rebuild doc tables from this, never from memory.
 *   --check    assert that every doc's hook NUMBERS *and* per-tier MEMBERSHIP match
 *              the derived truth. Catches both count drift AND membership drift
 *              (the 2026-06-22 class: README listed the 5 disabled hooks as Tier A
 *              default-on while omitting the 5 actually-wired ones — a count-only
 *              guard would have passed it green).
 *
 * Top-level `modules` (hooks/hooks.json, P1d): an array of paths relative to hooks/hooks.json,
 * each a regular .ts/.tsx file under mods/. Reported as its own `mods: <n>` tier, never mixed
 * into the classic hook counts (stemsFromHookBlock walks only hooksJson.hooks); `--check`
 * fails on a missing or invalid module path.
 *
 * --against <root>: cross-version wiring check (01MAPPK3N64MCG3QXHD20XP34X). A seat reads
 *              hooks/hooks.json once at startup, so between a file swap and its reload the
 *              tree is mixed: NEW wiring on OLD files (a rollback is OLD wiring on NEW files).
 *              Neither may name a file that is not there. Two directions against the other
 *              root: every file this version's wiring uses must exist there, and every file
 *              the other version's wiring uses must still exist here. Exit 2 when the other
 *              root has no hooks/hooks.json — an unreadable other version is never a pass.
 *
 * Exit: 0 = in sync (or default print) / 1 = drift found / 2 = usage / env error.
 *
 * Wired into scripts/preflight-portability.sh. When you add/remove/move a hook,
 * re-run `node scripts/check-hook-inventory.js` and rebuild the doc tables from it.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseChainCommand, unwrapHookCommand } = require('./lib/chain-command.js');

const REPO = path.resolve(__dirname, '..');
// Paths come from the layout registry (scripts/lib/repo-layout.js), never from literals here.
const LAYOUT = require('./lib/repo-layout.js');
const HOOKS_DIR_REL = LAYOUT.path('hooks_dir');
const HOOKS_JSON = LAYOUT.path('hooks_json');
const OPT_IN_MANIFEST = LAYOUT.path('opt_in_manifest');
const HOOKS_README = LAYOUT.path('hooks_readme');
const POST_TOOL_CHAIN_LIB = LAYOUT.path('post_tool_chain_lib');
const STOP_AGGREGATOR_LIB = LAYOUT.path('stop_aggregator_lib');
const SUBAGENT_START_CHAIN = LAYOUT.path('subagent_start_chain');
const HOOKS_DIR = path.join(REPO, HOOKS_DIR_REL);

// hooks/ scripts that are NOT hooks themselves (libs, tests, diagnostics, backups).
const NON_HOOK = [
  /-lib\.js$/, /\.test\.js$/, /^capture-payload\.js$/, /^_transcript-timing-probe\.js$/,
  /^transcript-reader\.test\.js$/, /\.bak$/,
  /^opt-in-multiplexer\.js$/, // D6 infrastructure, not a user-facing hook stem
  /^opt-in-multiplexer-stop\.sh$/, // the sh gate in front of `opt-in-multiplexer.js Stop` (01MA6CR59EE13MR5XBR6A7CWF4): same Stop table, provably idle Stops start no node — unwraps to the multiplexer, never counted itself
  /^stop-aggregator\.js$/, // M0 Stop aggregator: infrastructure that hosts wired Stop stems (same expansion as the chain)
  /^stop-aggregator-prefilter\.sh$/, // the sh pre-filter in front of the aggregator: same chain, drops provably idle members before node starts
  /^per-turn-gate-subagent\.sh$/, // the sh pre-filter in front of per-turn-gate.js on SubagentStop: exits when no gate file exists anywhere (unwraps to the same stem)
  /^post-tool-chain\.js$/, // guard-port chain (BL-0241): infrastructure that hosts wired stems; expanded via CHAIN_COMMANDS below
  /^subagent-start-chain\.js$/, // SubagentStart chain: infrastructure that hosts wired stems; expanded via CHAIN_COMMANDS below
  /^fleet-hook-run\.sh$/, // wrapper around wired hooks; unwrapHookCommand credits the wrapped stem
];

function die(msg, code) { console.error(msg); process.exit(code === undefined ? 2 : code); }

// Tombstones keep a deleted hook's path loadable for seats that have not reloaded
// plugin hooks.json. They are not inventory members (wired or disabled).
const TOMBSTONE_MARK = '已刪 hook 的墓碑';
function isTombstoneFile(abs) {
  try { return fs.readFileSync(abs, 'utf8').includes(TOMBSTONE_MARK); }
  catch (e) { return false; }
}

function readJson(rel) {
  const p = path.join(REPO, rel);
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { die(`cannot read/parse ${rel}: ${e.message}`, 2); }
}

// basename of a hook command → script stem (no extension), e.g.
// "node ${CLAUDE_PLUGIN_ROOT}/hooks/branch-protection.js" → "branch-protection"
const HOOK_CMD_RE = new RegExp(`${HOOKS_DIR_REL.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&')}/([A-Za-z0-9_-]+)\\.(js|sh)`);
function stemFromCommand(cmd) {
  const m = unwrapHookCommand(cmd).match(HOOK_CMD_RE);
  return m ? m[1] : null;
}

// D6: the per-event opt-in multiplexer owns these stems. When the multiplexer is
// wired for an event, each listed stem counts as wired (direct registrations are
// removed to avoid spawning disabled opt-in handlers on every tool call).
const MULTIPLEXER_EVENT_TABLE = {
  UserPromptSubmit: [], // batch-E teardown (2026-12-25) emptied the table; the idle registration was removed (01M9V94HT5PSXH5PH9X1P428SF). The key stays so a re-added registration expands to the same (empty) membership.
  PreToolUse: [
    'branch-protection', 'exec-boundary', 'commit-secret-scan',
    'dispatch-model-guard',
  ],
  PostToolUse: [
    'context-budget', 'accumulator', 'test-runner', 'design-quality', 'plan-gap-hint',
    'work-order-adopt', 'reload-watch',
  ],
  Stop: [
    'cost-tracker', 'session-summary', 'check-console', 'batch-format', 'askpm-log',
  ],
};

// Guard port (BL-0241): post-tool-chain.js runs several observers in one process. scripts/lib/chain-command.js is the
// one parser (quotes, escapes, ordered members; an unparseable chain command is an error, never a default list).
// MEMBERS has one source, hooks/post-tool-chain-lib.js, read as text (not require'd: it pulls in hooks/_shared).
function chainMembersList(kind, parallel, pre) {
  const libRel = kind === 'stop-aggregator' ? STOP_AGGREGATOR_LIB : kind === 'subagent-start-chain' ? SUBAGENT_START_CHAIN : POST_TOOL_CHAIN_LIB;
  const src = fs.readFileSync(path.join(REPO, libRel), 'utf8');
  const name = pre ? 'PRE_MEMBERS' : parallel ? 'PARALLEL_MEMBERS' : 'MEMBERS';
  const lit = src.match(new RegExp(`const ${name} = \\[([^\\]]*)\\]`));
  if (!lit) throw new Error(`cannot find ${name} in ${libRel}`);
  return [...lit[1].matchAll(/'([A-Za-z0-9_-]+)'/g)].map((x) => x[1]);
}

// The one allowed double registration: a post-tool-chain FOLDED_MEMBERS hook may also keep its own command when that
// command starts with exactly this switch, which makes it exit unless the chain leaves the member out.
const FOLD_GUARD = '[ "${AUTOPILOT_HOOK_FOLD:-1}" = 0 ] || [ "${AUTOPILOT_HOOK_CHAIN:-}" = 0 ] || exit 0; exec ';
function foldedMembers() {
  try {
    const lit = fs.readFileSync(path.join(REPO, POST_TOOL_CHAIN_LIB), 'utf8').match(/const FOLDED_MEMBERS = \[([^\]]*)\]/);
    return lit ? [...lit[1].matchAll(/'([A-Za-z0-9_-]+)'/g)].map((x) => x[1]) : [];
  } catch { return []; }
}

function stemsFromHookBlock(eventMap, problems) {
  const out = new Set();
  for (const event of Object.keys(eventMap || {})) {
    const seen = new Map(); // stem -> how it was registered in this event ('direct' | 'chain' | 'fallback' | 'folded')
    const note = (stem, how) => {
      const before = seen.get(stem);
      if ((before === 'chain' && how === 'fallback') || (before === 'fallback' && how === 'chain')) { seen.set(stem, 'folded'); return; }
      if (problems && seen.has(stem)) problems.push(`${HOOKS_JSON}: ${event}: "${stem}" registered more than once (${seen.get(stem)} and ${how})`);
      seen.set(stem, how);
    };
    for (const matcher of eventMap[event]) {
      for (const h of matcher.hooks || []) {
        let chain = null;
        try { chain = parseChainCommand(unwrapHookCommand(h.command || '')); } catch (e) { if (problems) problems.push(`${HOOKS_JSON}: ${event}: ${e.message}`); continue; }
        if (chain) {
          let defaults = [];
          try { defaults = chainMembersList(chain.chain, chain.parallel, chain.pre); } catch (e) { if (problems) problems.push(`${HOOKS_JSON}: ${event}: ${e.message}`); }
          // Order: the members must appear in MEMBERS order (plan 2.5: the registration order within one event is preserved).
          const idx = chain.members.map((m) => defaults.indexOf(m));
          if (problems && idx.some((i, k) => i >= 0 && k > 0 && idx[k - 1] >= 0 && i < idx[k - 1])) {
            problems.push(`${HOOKS_JSON}: ${event}: ${chain.chain || 'post-tool-chain'} members [${chain.members.join(' ')}] are out of MEMBERS order [${defaults.join(' ')}]`);
          }
          for (const stem of chain.members) {
            if (problems && !defaults.includes(stem)) problems.push(`${HOOKS_JSON}: ${event}: ${chain.chain || 'post-tool-chain'} member "${stem}" is not in the chain's MEMBERS`);
            note(stem, 'chain');
            // The multiplexer is infrastructure: it is expanded to its table, never counted itself.
            if (stem === 'opt-in-multiplexer') for (const s of (MULTIPLEXER_EVENT_TABLE[event] || [])) out.add(s);
            else out.add(stem);
          }
          continue;
        }
        const s = stemFromCommand(h.command || '');
        if (!s) continue;
        note(s, String(h.command).startsWith(FOLD_GUARD) && foldedMembers().includes(s) ? 'fallback' : 'direct');
        if (s === 'opt-in-multiplexer') {
          // Expand multiplexed opt-in membership for this event.
          for (const stem of (MULTIPLEXER_EVENT_TABLE[event] || [])) out.add(stem);
          continue;
        }
        out.add(s);
      }
    }
  }
  return out;
}

// Validate hooks.json top-level `modules`: array of strings, each relative to hooks/, resolving
// to an existing regular .ts/.tsx file under <repo>/mods/. Returns a list of error strings.
function validateModules(modules) {
  if (modules === undefined) return [];
  if (!Array.isArray(modules)) return [`${HOOKS_JSON}: "modules" must be an array of paths`];
  const errs = [];
  const modsRoot = path.join(REPO, 'mods') + path.sep;
  for (const m of modules) {
    if (typeof m !== 'string' || !m) { errs.push(`${HOOKS_JSON}: modules entry is not a non-empty string: ${JSON.stringify(m)}`); continue; }
    const abs = path.resolve(HOOKS_DIR, m);
    if (!abs.startsWith(modsRoot)) { errs.push(`${HOOKS_JSON}: module "${m}" must live under mods/`); continue; }
    if (!/\.tsx?$/.test(abs)) { errs.push(`${HOOKS_JSON}: module "${m}" must end in .ts or .tsx`); continue; }
    let st = null;
    try { st = fs.statSync(abs); } catch (e) { /* missing */ }
    if (!st) errs.push(`${HOOKS_JSON}: module "${m}" does not exist`);
    else if (!st.isFile()) errs.push(`${HOOKS_JSON}: module "${m}" is not a regular file`);
  }
  return errs;
}

function deriveInventory() {
  const hooksJson = readJson(HOOKS_JSON);
  const manifest = readJson(OPT_IN_MANIFEST);

  const modules = hooksJson.modules;
  const modErrors = validateModules(modules);

  // Everything actually wired in hooks.json.
  const chainProblems = [];
  const wired = stemsFromHookBlock(hooksJson.hooks, chainProblems);

  // The opt-in subset is declared in the manifest (default-off, self-gated).
  const optInList = Array.isArray(manifest.opt_in) ? manifest.opt_in : [];
  const optIn = new Set(optInList);

  // Contract: every manifest opt-in stem MUST be wired in hooks.json. A stem listed
  // opt-in but unwired would silently vanish from BOTH tiers (not in default-on
  // because it's opt-in; not actually wired) — fail closed rather than miscount.
  const unwired = optInList.filter((s) => !wired.has(s));
  // an unreadable chain command hides its members: report that (below) rather than the stems it hid
  if (unwired.length && !chainProblems.length) die(`opt-in-manifest.json lists hooks not wired in hooks.json: ${unwired.join(', ')}`, 2);

  // Default-on = wired minus the opt-in subset.
  const defaultOn = new Set([...wired].filter((s) => !optIn.has(s)));

  // All real hook scripts on disk; disabled = on disk but wired nowhere.
  const all = new Set();
  for (const f of fs.readdirSync(HOOKS_DIR)) {
    if (!/\.(js|sh)$/.test(f)) continue;
    if (NON_HOOK.some((re) => re.test(f))) continue;
    if (isTombstoneFile(path.join(HOOKS_DIR, f))) continue;
    all.add(f.replace(/\.(js|sh)$/, ''));
  }
  const disabled = new Set([...all].filter((s) => !wired.has(s)));

  return {
    defaultOn: [...defaultOn].sort(),
    optIn: [...optIn].sort(),
    disabled: [...disabled].sort(),
    wired: [...wired].sort(),
    mods: Array.isArray(modules) ? modules.length : 0,
    modErrors: [...modErrors, ...chainProblems],
    get total() { return this.defaultOn.length + this.optIn.length + this.disabled.length; },
  };
}

// Stems registered in hooks.json during the last 14 days but not wired now must
// still exist on disk (tombstone or leftover script) so unreloaded seats can load them.
function recentlyRegisteredStems() {
  let shas;
  try {
    shas = execFileSync(
      'git',
      ['-C', REPO, 'log', '--since=14 days ago', '--pretty=%H', '--', HOOKS_JSON],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim().split('\n').filter(Boolean);
  } catch (e) {
    return null;
  }
  // Include the manifest that was current at the start of the 14-day window.
  // Commits inside the window only show versions *after* each hooks.json change;
  // a stem registered earlier and left untouched would otherwise vanish from the
  // union the moment it is dropped, and --check would miss the missing file.
  try {
    const atWindowStart = execFileSync(
      'git',
      ['-C', REPO, 'log', '-1', '--until=14 days ago', '--pretty=%H', '--', HOOKS_JSON],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    if (atWindowStart && !shas.includes(atWindowStart)) shas.push(atWindowStart);
  } catch (e) { /* no hooks.json history before the window */ }
  const historical = new Set();
  for (const sha of shas) {
    let text;
    try {
      text = execFileSync(
        'git',
        ['-C', REPO, 'show', `${sha}:${HOOKS_JSON}`],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (e) { continue; }
    try {
      const parsed = JSON.parse(text);
      for (const stem of stemsFromHookBlock(parsed.hooks, null)) historical.add(stem);
    } catch (e) { /* skip an unreadable historical manifest */ }
  }
  return historical;
}

function checkRecentTombstones(errors, inv) {
  const historical = recentlyRegisteredStems();
  if (!historical) return;
  const wired = new Set(inv.wired);
  for (const stem of [...historical].sort()) {
    if (wired.has(stem)) continue;
    const js = path.join(HOOKS_DIR, `${stem}.js`);
    const sh = path.join(HOOKS_DIR, `${stem}.sh`);
    if (fs.existsSync(js) || fs.existsSync(sh)) continue;
    errors.push(`hooks/${stem}.js: unregistered in the last 14 days but the file is missing; leave a tombstone so unreloaded seats do not crash`);
  }
}

// ---- --against: the two wiring directions (01MAPPK3N64MCG3QXHD20XP34X) ----

// A path in a command string that starts at the plugin-root variable, braces or not:
// `${CLAUDE_PLUGIN_ROOT}/hooks/x.js` and `$CLAUDE_PLUGIN_ROOT/hooks/x.js` name the same file.
const PLUGIN_ROOT_PATH_RE = /(?:\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT)\/([A-Za-z0-9_][A-Za-z0-9_./-]*)/g;

// Every file one hooks.json command reads, as a path relative to the plugin root.
//
// The shapes in hooks/hooks.json, read before this parser was written:
//   node --require=${CLAUDE_PLUGIN_ROOT}/hooks/_shared/<x>-preload.js ${CLAUDE_PLUGIN_ROOT}/hooks/<stem>.js
//   [ "${AUTOPILOT_HOOK_FOLD:-1}" = 0 ] || … ; exec node --require=… …   (the fold guard, same paths)
//   node … ${CLAUDE_PLUGIN_ROOT}/hooks/opt-in-multiplexer.js Stop        (a trailing argument)
//   sh ${CLAUDE_PLUGIN_ROOT}/hooks/<stem>.sh                             (pure-sh prefilter)
//   sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh <name> [members]    (the wrapper)
//   f=${CLAUDE_PLUGIN_ROOT}/hooks/<stem>.sh;[ -f "$f" ]||{…}; exec sh "$f" [members]
// So every shape names its own files through the variable — including the `--require=` ones,
// which is why the paths are read out of the string rather than out of a parsed argv. The
// wrapper shapes name two more things the variable does not spell out: the hook the wrapper
// runs (`<name>`) and the chain members it hands on. unwrapHookCommand already rewrites a
// wrapper to the node command it ends in, so reading the paths BOTH as written and after
// unwrapping picks up the wrapper's target; parseChainCommand then names the members, each
// of which the chain loads as hooks/<stem>.js.
// A command that cannot be read, or that names the variable but yields no file, is reported
// rather than skipped: a silently skipped command is wiring nobody checked.
// A member that lives inside its chain script has no hooks/<stem>.js; the chain file itself is
// already read out of the command. Older versions carry the same member, so the list is here
// and not read from either tree.
const INLINE_CHAIN_MEMBERS = { 'subagent-start-chain': ['knowledge-start'] };

function commandFiles(cmd) {
  const files = new Set();
  const unwrapped = unwrapHookCommand(cmd);
  for (const text of [cmd, unwrapped]) {
    PLUGIN_ROOT_PATH_RE.lastIndex = 0;
    let m;
    while ((m = PLUGIN_ROOT_PATH_RE.exec(text)) !== null) files.add(m[1]);
  }
  let chain = null;
  try { chain = parseChainCommand(unwrapped); }
  catch (e) { return { files, error: `chain command cannot be parsed: ${e.message}` }; }
  const inline = (chain && INLINE_CHAIN_MEMBERS[chain.chain]) || [];
  if (chain) for (const stem of chain.members) if (!inline.includes(stem)) files.add(`${HOOKS_DIR_REL}/${stem}.js`);
  return { files, error: null };
}

// One version's wiring: file → the commands that use it, plus the commands that could not be
// read. `root` lets the same function read this tree and the tree named by --against.
function collectWiring(root, rel) {
  const out = { byFile: new Map(), unreadable: [] };
  const abs = path.join(root, rel);
  let json;
  try { json = JSON.parse(fs.readFileSync(abs, 'utf8')); }
  catch (e) { out.error = `${abs}: cannot read/parse: ${e.message}`; return out; }
  const eventMap = json.hooks || {};
  for (const event of Object.keys(eventMap)) {
    for (const matcher of eventMap[event] || []) {
      for (const h of matcher.hooks || []) {
        const cmd = String(h.command || '');
        const label = `${rel}: ${event}: ${cmd.slice(0, 120)}`;
        const { files, error } = commandFiles(cmd);
        if (error) out.unreadable.push(`${label} — ${error}`);
        else if (!files.size) out.unreadable.push(`${label} — no file could be read out of this command`);
        for (const f of files) {
          if (!out.byFile.has(f)) out.byFile.set(f, []);
          out.byFile.get(f).push(label);
        }
      }
    }
  }
  return out;
}

const WIRING_HELP_1 = '分兩班車：先放檔，下一班才接線';
const WIRING_HELP_2 = '線上接線還在用，等全部席重載後的下一班再刪';

// Neither direction may name a file that is not there. Direction 1 is a seat that has not
// reloaded yet running NEW wiring against OLD files; direction 2 is a rollback running OLD
// wiring against NEW files. Zero files in a direction is not a pass either: that is a tree
// whose wiring this check did not read.
function wiringCheck(otherRoot) {
  const abs = path.resolve(otherRoot);
  let st = null;
  try { st = fs.statSync(abs); } catch (e) { /* reported below */ }
  if (!st) die(`--against: no such directory: ${abs}`, 2);
  if (!st.isDirectory()) die(`--against: not a directory: ${abs}`, 2);
  const otherJson = path.join(abs, HOOKS_JSON);
  if (!fs.existsSync(otherJson)) {
    die(`--against: ${otherJson} does not exist; point --against at a plugin root that carries hooks/hooks.json`, 2);
  }

  const mine = collectWiring(REPO, HOOKS_JSON);
  const theirs = collectWiring(abs, HOOKS_JSON);
  const errors = [];
  for (const side of [mine, theirs]) if (side.error) errors.push(side.error);
  for (const line of mine.unreadable) errors.push(`this version — ${line}`);
  for (const line of theirs.unreadable) errors.push(`${abs} — ${line}`);

  for (const [f, labels] of [...mine.byFile].sort()) {
    if (fs.existsSync(path.join(abs, f))) continue;
    errors.push(`direction 1 (new wiring, old files): ${f} is used by ${labels.join(' ; ')} but is missing in ${abs} — ${WIRING_HELP_1}`);
  }
  for (const [f, labels] of [...theirs.byFile].sort()) {
    if (fs.existsSync(path.join(REPO, f))) continue;
    errors.push(`direction 2 (old wiring, new files): ${f} is used by ${labels.join(' ; ')} in ${abs} but is missing here — ${WIRING_HELP_2}`);
  }
  if (!mine.byFile.size) errors.push(`direction 1 checked 0 files: no file could be read out of ${path.join(REPO, HOOKS_JSON)}`);
  if (!theirs.byFile.size) errors.push(`direction 2 checked 0 files: no file could be read out of ${otherJson}`);

  if (errors.length) {
    console.error(`Hook wiring drift against ${abs}:\n`);
    for (const e of errors) console.error(`  ✗ ${e}`);
    process.exit(1);
  }
  console.log(`✓ wiring vs ${abs}: ${mine.byFile.size} file(s) this version wires, ${theirs.byFile.size} file(s) the other version wires`);
}

function printInventory(inv) {
  console.log('Hook inventory (derived from hooks.json + opt-in-manifest.json):\n');
  console.log(`  total          : ${inv.total}`);
  console.log(`  default-on (${inv.defaultOn.length}) : ${inv.defaultOn.join(', ')}`);
  console.log(`  opt-in     (${inv.optIn.length}) : ${inv.optIn.join(', ')}`);
  console.log(`  disabled   (${inv.disabled.length}) : ${inv.disabled.join(', ')}`);
  console.log(`  mods: ${inv.mods}   (top-level modules in hooks.json; separate from the hook tiers)`);
}

// ---- --check ----

function fileText(rel) {
  try { return fs.readFileSync(path.join(REPO, rel), 'utf8'); }
  catch (e) { return null; }
}

// Pull "(N default-on, M opt-in[, K disabled])" style numbers from a description string.
function tallyNums(text) {
  if (!text) return null;
  const total = text.match(/(\d+)\s*hooks?/i) || text.match(/hooks-(\d+)/);
  const don = text.match(/(\d+)\s*default-on/i) || text.match(/預設啟用[（(](\d+)/);
  const opt = text.match(/(\d+)\s*opt-in/i) || text.match(/可選啟用[（(](\d+)/);
  const dis = text.match(/(\d+)\s*(?:shipped-but-)?disabled/i);
  return {
    total: total ? +total[1] : null,
    defaultOn: don ? +don[1] : null,
    optIn: opt ? +opt[1] : null,
    disabled: dis ? +dis[1] : null,
  };
}

function checkTally(errors, rel, lineMatch, inv, want) {
  const text = fileText(rel);
  if (text === null) { errors.push(`${rel}: not found`); return; }
  const line = text.split('\n').find((l) => lineMatch.test(l));
  if (!line) { errors.push(`${rel}: no line matching ${lineMatch}`); return; }
  const n = tallyNums(line);
  for (const key of want) {
    const expect = key === 'total' ? inv.total : inv[key].length;
    if (n[key] !== null && n[key] !== expect) {
      errors.push(`${rel}: ${key}=${n[key]} but derived ${key}=${expect}  («${line.trim().slice(0, 90)}»)`);
    }
  }
}

// English Tier headers write the tier size as "(N hooks)" — extract that and
// compare to the expected tier count (the "(N hooks)" form otherwise parses as a
// generic total and the tier assertion silently no-ops).
function checkHeaderCount(errors, rel, headerRe, expected) {
  const text = fileText(rel);
  if (text === null) { errors.push(`${rel}: not found`); return; }
  const line = text.split('\n').find((l) => headerRe.test(l));
  if (!line) { errors.push(`${rel}: no header matching ${headerRe}`); return; }
  const m = line.match(/\((\d+)\s*hooks?\)/i);
  if (!m) { errors.push(`${rel}: header has no "(N hooks)" count («${line.trim()}»)`); return; }
  if (+m[1] !== expected) errors.push(`${rel}: header count=${m[1]} but derived=${expected}  («${line.trim()}»)`);
}

// Slice the Tier-A (default-on) block out of a hooks doc and assert membership.
function checkTierAMembership(errors, rel, inv) {
  const text = fileText(rel);
  if (text === null) { errors.push(`${rel}: not found`); return; }
  // Tier A block = from a "Default-On"/"預設啟用" header to the next "Opt-In"/"可選啟用"/"Tier B" header.
  const startRe = /^#+.*(Default-On|預設啟用)/m;
  const endRe = /^#+.*(Opt-In|可選啟用|Tier B)/m;
  const s = text.search(startRe);
  if (s < 0) { errors.push(`${rel}: no Tier-A header found`); return; }
  const rest = text.slice(s + 1);
  const e = rest.search(endRe);
  const block = e < 0 ? rest : rest.slice(0, e);

  for (const name of inv.disabled) {
    const re = new RegExp(`(^|[^A-Za-z0-9_-])${name}([^A-Za-z0-9_-]|$)`);
    if (re.test(block)) errors.push(`${rel}: DISABLED hook "${name}" is listed under Tier-A default-on (membership drift)`);
  }
  for (const name of inv.defaultOn) {
    const re = new RegExp(`(^|[^A-Za-z0-9_-])${name}([^A-Za-z0-9_-]|$)`);
    if (!re.test(block)) errors.push(`${rel}: default-on hook "${name}" is MISSING from the Tier-A table`);
  }
}

function checkTierBMembership(errors, rel, inv) {
  const text = fileText(rel);
  if (text === null) { errors.push(`${rel}: not found`); return; }
  // Tier B block = from an "Opt-In"/"可選啟用"/"Tier B" header to the next top-level
  // "## " section header (e.g. "## Secret Patterns") or EOF. Symmetric to the Tier-A
  // check so a renamed/dropped opt-in name can't pass green (the count-blind class, Tier B).
  const startRe = /^#+.*(Opt-In|可選啟用|Tier B)/m;
  const s = text.search(startRe);
  if (s < 0) { errors.push(`${rel}: no Tier-B header found`); return; }
  const rest = text.slice(s + 1);
  const e = rest.search(/^## /m);
  const block = e < 0 ? rest : rest.slice(0, e);

  for (const name of inv.disabled) {
    const re = new RegExp(`(^|[^A-Za-z0-9_-])${name}([^A-Za-z0-9_-]|$)`);
    if (re.test(block)) errors.push(`${rel}: DISABLED hook "${name}" is listed under Tier-B opt-in (membership drift)`);
  }
  for (const name of inv.optIn) {
    const re = new RegExp(`(^|[^A-Za-z0-9_-])${name}([^A-Za-z0-9_-]|$)`);
    if (!re.test(block)) errors.push(`${rel}: opt-in hook "${name}" is MISSING from the Tier-B table`);
  }
}

function runCheck(inv) {
  const errors = [...inv.modErrors];
  // Canonical description lines (numbers).
  checkTally(errors, '.claude-plugin/plugin.json', /"description"/, inv, ['total', 'defaultOn', 'optIn', 'disabled']);
  checkTally(errors, 'plugin.json', /"description"/, inv, ['total', 'defaultOn', 'optIn', 'disabled']);
  checkTally(errors, '.claude-plugin/marketplace.json', /"description"/, inv, ['total', 'defaultOn', 'optIn', 'disabled']);
  // CLAUDE.md (byte-capped) carries only the short pointer "N hooks (M wired, K disabled)";
  // the default-on/opt-in split is asserted on the plugin manifests above and hooks/README.md below.
  checkTally(errors, 'CLAUDE.md', /\d+ hooks \(/, inv, ['total']);
  // README badges (total) only. As of v2.25.12 the README pair is a slim onboarding
  // surface — the hooks Tier tables + intro tally + Tier-A membership were relocated to
  // hooks/README.md, which is now the SOLE doc whose hook BODY is asserted here. Both
  // READMEs still carry the hooks-<N> hero badge, so the total stays pinned on them.
  checkTally(errors, 'README.md', /hooks-\d+-/, inv, ['total']);
  checkTally(errors, 'README.zh-TW.md', /hooks-\d+-/, inv, ['total']);
  // hooks/README.md — canonical hooks doc: intro PROSE tally + Tier headers + Tier-A
  // membership (the count-blind class — 2026-06-22). A stale prose number escaped both
  // gates once (v2.23.0); the intro-tally regex survives the disabled tier going to zero.
  checkTally(errors, HOOKS_README, /opt-in\*\* \(Tier B/, inv, ['defaultOn', 'optIn']);
  checkHeaderCount(errors, HOOKS_README, /Default-On \(\d+ hooks\)/, inv.defaultOn.length);
  checkHeaderCount(errors, HOOKS_README, /Opt-In \(\d+ hooks\)/, inv.optIn.length);
  checkTierAMembership(errors, HOOKS_README, inv);
  checkTierBMembership(errors, HOOKS_README, inv);
  checkRecentTombstones(errors, inv);

  if (errors.length) {
    console.error('Hook inventory drift:\n');
    for (const e of errors) console.error(`  ✗ ${e}`);
    console.error('\nDerived truth:');
    printInventory(inv);
    process.exit(1);
  }
  console.log(`✓ hook inventory in sync: ${inv.total} hooks (${inv.defaultOn.length} default-on, ${inv.optIn.length} opt-in, ${inv.disabled.length} disabled); mods: ${inv.mods}`);
}

function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === '--help' || argv[0] === '-h') {
    console.log('Usage: node scripts/check-hook-inventory.js [--check] [--against <root>]\n');
    console.log('  (no args)          print the derived canonical hook inventory (regeneration oracle)');
    console.log('  --check             assert all docs match derived counts AND per-tier membership; exit 1 on drift');
    console.log('  --against <root>    absolute path of another version\'s root; check both wiring directions');
    console.log('                      against it (exit 1 on a missing file, 2 when <root> has no hooks/hooks.json)');
    process.exit(0);
  }
  const againstIdx = argv.indexOf('--against');
  const against = againstIdx >= 0 ? argv[againstIdx + 1] : null;
  if (againstIdx >= 0) {
    if (!against || against.startsWith('--')) die('--against needs the absolute path of another version\'s root', 2);
    const rest = argv.filter((_, i) => i !== againstIdx && i !== againstIdx + 1);
    if (rest.length && rest[0] !== '--check') die(`unknown arg: ${rest[0]}`, 2);
    wiringCheck(against);
    if (rest[0] === '--check') return runCheck(deriveInventory());
    return;
  }
  const arg = argv[0];
  const inv = deriveInventory();
  if (arg === '--check') return runCheck(inv);
  if (arg) die(`unknown arg: ${arg}`, 2);
  printInventory(inv);
}

module.exports = { deriveInventory };
if (require.main === module) main();
