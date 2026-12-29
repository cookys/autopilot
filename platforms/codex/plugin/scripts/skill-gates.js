#!/usr/bin/env node
'use strict';

/**
 * skill-gates — per-role default skill-listing gates.
 *
 * Mechanism (verified against the installed Claude Code 2.1.358 binary, not
 * assumed): settings key `skillOverrides`, keyed by skill name, values
 *   "name-only"          lists the skill without its description
 *   "user-invocable-only" hides it from the model listing but keeps /name
 *   "off"                hides it from both
 * Absent = on (full listing). The binary's own settings description reads:
 * "Per-skill listing overrides keyed by skill name. ... Absent = on."
 *
 * What was checked and NOT used, because no basis was found in the binary or
 * in this repo:
 *   - agent frontmatter `skills:` — no such key exists in agents/*.md and no
 *     skill-listing key appears next to tools/model/omitClaudeMd; only
 *     `disallowedTools` (a tool deny list, not a skill list) exists.
 *   - plugin.json `skills` list — plugin.json carries no skills field; skill
 *     discovery is by directory scan (`<plugin>/skills/`, `.claude/skills/`).
 *   - skill frontmatter `disable-model-invocation` — it exists in the binary
 *     but is a global per-skill switch baked into the SKILL.md, not a
 *     per-role gate, so it cannot give a foreman and an implementer different
 *     listings. Not used here.
 *
 * So this script only emits `skillOverrides` settings JSON from the defaults
 * in config/skill-gates.json. It never writes the real Claude config dir:
 * --emit --out under ~/.claude, or under the profile dir CLAUDE_CONFIG_DIR
 * selects, is refused (exit 2). Callers pass the emitted JSON via
 * `claude --settings <file>` or merge it into a sandbox config dir.
 *
 * Subcommands:
 *   --measure [--gates <path>] [--root <dir>] [--json]
 *       Re-runnable before/after measurement: for every role, the opening
 *       skill-listing size (description bytes + chars of the skills left on)
 *       vs the full listing, and the bytes saved.
 *   --emit --role <foreman|implementer|main> [--gates <path>] [--root <dir>]
 *       [--out <file>]
 *       Print (or write) `{"skillOverrides": {...}}` for the role.
 *   --check [--gates <path>] [--root <dir>]
 *       Validate the defaults file against the skills actually on disk:
 *       unknown skill keys and bad values are violations (exit 1).
 *
 * Optional flags:
 *   --gates <path>  Defaults file (default: config/skill-gates.json)
 *   --root <dir>    Repo root override (default: parent of scripts/)
 *   --json          Machine output for --measure (default for --emit/--check)
 *   --help, -h      Show help
 *
 * Exit codes: 0 ok; 1 check violations; 2 usage error / real-config write
 * refused / unknown role / unreadable input.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { measureSkills, parseSkillDescription } = require('./measure-seat-injection');

const HELP = `Usage:
  node scripts/skill-gates.js --measure [--gates <path>] [--root <dir>] [--json]
  node scripts/skill-gates.js --emit --role <foreman|implementer|main> [--gates <path>] [--root <dir>] [--out <file>]
  node scripts/skill-gates.js --check [--gates <path>] [--root <dir>]

Modes:
  --measure  Per-role opening skill-listing size (description bytes + chars of
             skills left on) vs the full listing, and bytes saved.
  --emit     Print (or write with --out) {"skillOverrides": {...}} for a role.
             Refuses --out under a real Claude config dir (~/.claude or the
             CLAUDE_CONFIG_DIR profile dir).
  --check    Validate config/skill-gates.json against skills on disk.

Exit codes: 0 ok; 1 --check violations; 2 usage / unknown role / unreadable input.`;

const VALID_VALUES = new Set(['name-only', 'user-invocable-only', 'off']);
const REQUIRED_ROLES = ['foreman', 'implementer', 'main'];

class SkillGateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillGateError';
    this.code = code;
  }
}

/** Exit code for a caught error: only a numeric code is usable. Node fs errors
 *  carry string codes (ENOENT, EACCES, ...) — process.exit('ENOENT') throws
 *  ERR_INVALID_ARG_TYPE instead of exiting 2. */
function exitCodeFor(error) {
  return typeof error.code === 'number' ? error.code : 2;
}

function fail(code, message) {
  throw new SkillGateError(code, message);
}

function parseArgs(argv) {
  const opts = { mode: null, role: null, gatesPath: null, rootDir: null, out: null, json: false, help: false };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; }
    else if (arg === '--measure') { opts.mode = 'measure'; }
    else if (arg === '--emit') { opts.mode = 'emit'; }
    else if (arg === '--check') { opts.mode = 'check'; }
    else if (arg === '--json') { opts.json = true; }
    else if (arg === '--role') { opts.role = argv[++i] || fail(2, '--role requires a value'); }
    else if (arg === '--gates') { opts.gatesPath = argv[++i] || fail(2, '--gates requires a value'); }
    else if (arg === '--root') { opts.rootDir = argv[++i] || fail(2, '--root requires a value'); }
    else if (arg === '--out') { opts.out = argv[++i] || fail(2, '--out requires a value'); }
    else fail(2, `unknown argument: ${arg}`);
  }
  if (opts.mode && (opts.mode === 'emit' || opts.mode === 'measure' || opts.mode === 'check')) {
    // nothing mode-specific to validate here; --emit role check happens in run()
  }
  return opts;
}

function loadGates(gatesPath) {
  let raw;
  try {
    raw = fs.readFileSync(gatesPath, 'utf8');
  } catch (error) {
    fail(2, `cannot read gates file ${gatesPath}: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(2, `gates file ${gatesPath} is not valid JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.roles || typeof parsed.roles !== 'object') {
    fail(2, `gates file ${gatesPath} has no roles object`);
  }
  return parsed;
}

/** Map of skill name -> {bytes, chars} for every skills/<name>/SKILL.md. */
function loadSkillSizes(rootDir) {
  const measured = measureSkills(rootDir);
  const sizes = {};
  for (const name of Object.keys(measured.skills)) {
    const content = fs.readFileSync(path.join(rootDir, 'skills', name, 'SKILL.md'), 'utf8');
    sizes[name] = {
      bytes: measured.skills[name],
      chars: parseSkillDescription(content).length,
    };
  }
  return sizes;
}

function roleOverrides(gates, role) {
  const entry = gates.roles[role];
  if (!entry) fail(2, `unknown role: ${role} (known: ${Object.keys(gates.roles).join(', ')})`);
  if (!entry.overrides || typeof entry.overrides !== 'object' || Array.isArray(entry.overrides)) {
    fail(2, `role ${role} has no overrides object`);
  }
  return entry.overrides;
}

/**
 * Listing cost for a role: skills with no override count full description
 * bytes/chars (absent = on). "name-only" counts 0 description bytes (the
 * name itself is not part of the description-byte measurement used here).
 * "user-invocable-only" and "off" count 0. "on" is not a legal value —
 * checkGates rejects it; absent means on.
 */
function computeRoleListing(sizes, overrides) {
  const on = [];
  const off = [];
  let listingBytes = 0;
  let listingChars = 0;
  for (const name of Object.keys(sizes).sort()) {
    const value = overrides[name];
    if (value === undefined) {
      on.push(name);
      listingBytes += sizes[name].bytes;
      listingChars += sizes[name].chars;
    } else if (value === 'name-only') {
      on.push(name);
    } else {
      off.push(name);
    }
  }
  const totalBytes = Object.values(sizes).reduce((sum, s) => sum + s.bytes, 0);
  const totalChars = Object.values(sizes).reduce((sum, s) => sum + s.chars, 0);
  return {
    on,
    off,
    listing_bytes: listingBytes,
    listing_chars: listingChars,
    total_bytes: totalBytes,
    total_chars: totalChars,
    saved_bytes: totalBytes - listingBytes,
    saved_chars: totalChars - listingChars,
  };
}

function measureAll(rootDir, gates) {
  const sizes = loadSkillSizes(rootDir);
  const rows = {};
  for (const role of Object.keys(gates.roles).sort()) {
    rows[role] = {
      role,
      ...computeRoleListing(sizes, roleOverrides(gates, role)),
    };
  }
  return { schema_version: 1, skill_count: Object.keys(sizes).length, roles: rows };
}

function checkGates(rootDir, gates) {
  const sizes = loadSkillSizes(rootDir);
  const violations = [];
  for (const role of REQUIRED_ROLES) {
    if (!gates.roles[role]) violations.push(`missing required role: ${role}`);
  }
  for (const [role, entry] of Object.entries(gates.roles)) {
    if (!entry.overrides || typeof entry.overrides !== 'object' || Array.isArray(entry.overrides)) {
      violations.push(`role ${role}: overrides is not an object`);
      continue;
    }
    for (const [skill, value] of Object.entries(entry.overrides)) {
      if (!Object.prototype.hasOwnProperty.call(sizes, skill)) {
        violations.push(`role ${role}: override names unknown skill ${skill} (no skills/${skill}/SKILL.md)`);
      }
      if (!VALID_VALUES.has(value)) {
        violations.push(`role ${role}: skill ${skill} has invalid value ${JSON.stringify(value)} (expected one of ${[...VALID_VALUES].join(', ')})`);
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

/** Absolute form of `p` that does NOT collapse `..` or `.`: the guard must
 *  hand the resolver the path exactly as the write will see it, because `..`
 *  names a different directory before and after a symlink is followed. */
function absoluteUnnormalized(p) {
  if (path.isAbsolute(p)) return p;
  return `${process.cwd()}${path.sep}${p}`;
}

/** Segments of an absolute path below its root; empties (`//`) are dropped.
 *  win32 accepts either separator, so split on both there. */
function segmentsOf(abs, root) {
  const separator = process.platform === 'win32' ? /[\\/]+/ : path.sep;
  return abs.slice(root.length).split(separator).filter(Boolean);
}

/** Split a symlink target into the root resolution restarts at and the
 *  segments to enqueue. An absolute target restarts at its OWN parsed root:
 *  on win32 that can be a different drive or UNC share than the path being
 *  resolved (D:\alias -> C:\Users\me\.claude), so reusing the output's root —
 *  or keeping the drive component as an ordinary segment — would resolve the
 *  write somewhere else and slip the config-dir guard. A relative target
 *  returns root null and appends in place. win32 accepts either separator,
 *  so split on both there. `pathMod` is injectable so win32 semantics are
 *  testable on any host. */
function splitLinkTarget(target, pathMod = path) {
  const separator = pathMod.sep === '\\' ? /[\\/]+/ : pathMod.sep;
  if (!pathMod.isAbsolute(target)) {
    return { root: null, parts: target.split(separator).filter((part) => part !== '' && part !== '.') };
  }
  const targetRoot = pathMod.parse(target).root;
  return {
    root: targetRoot,
    parts: target.slice(targetRoot.length).split(separator).filter((part) => part !== '' && part !== '.'),
  };
}

/** Resolve `p` segment by segment, expanding symlinks (including dangling
 *  ones, which fs.realpathSync cannot see: writeFileSync follows a dangling
 *  final link and creates its target, so the guard must resolve the link's
 *  destination too). `p` is taken AS GIVEN — made absolute but never
 *  normalized, so `..` arrives intact and is applied in filesystem order
 *  instead of being collapsed away before the links are followed.
 *  Starting at the path root, pending segments sit in a
 *  queue; a symlink's target segments are spliced back to the front of the
 *  queue (an absolute target first resets the resolved-so-far part to the
 *  target's OWN root — see splitLinkTarget), `..` pops the resolved-so-far
 *  part (so it applies to where a symlink points, not to the link's own
 *  parent), and a nonexistent segment
 *  is appended literally since the write would create it. Returns null when
 *  symlink expansion exceeds 40 hops (a loop). */
function resolveThroughSymlinks(p) {
  const absolute = absoluteUnnormalized(p);
  const root = path.parse(absolute).root;
  let resolved = root;
  const queue = segmentsOf(absolute, root);
  let expansions = 0;
  while (queue.length > 0) {
    const comp = queue.shift();
    if (comp === '.') continue;
    if (comp === '..') {
      const parent = path.dirname(resolved);
      resolved = parent === resolved ? resolved : parent;
      continue;
    }
    const candidate = path.join(resolved, comp);
    let st;
    try {
      st = fs.lstatSync(candidate);
    } catch {
      resolved = candidate; // missing: append literally
      continue;
    }
    if (!st.isSymbolicLink()) {
      resolved = candidate;
      continue;
    }
    expansions += 1;
    if (expansions > 40) return null; // symlink loop
    const target = fs.readlinkSync(candidate);
    const { root: targetRoot, parts: targetParts } = splitLinkTarget(target);
    if (targetRoot !== null) resolved = targetRoot;
    queue.unshift(...targetParts);
  }
  return resolved;
}

/** Case-fold on darwin/win32 (case-insensitive filesystems), exact elsewhere. */
function normalizeForCompare(p) {
  return process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p;
}

function isWithinDir(candidate, dir) {
  if (!candidate || !dir) return false;
  const c = normalizeForCompare(candidate);
  const d = normalizeForCompare(dir);
  // A root dir ('/', 'C:\') already ends in the separator; appending another
  // would test for a double separator ('//') and miss every child.
  const prefix = d.endsWith(path.sep) ? d : d + path.sep;
  return c === d || c.startsWith(prefix);
}

/** Every config dir a live Claude session reads settings from: the
 *  `CLAUDE_CONFIG_DIR` profile dir when the caller set one (non-empty), plus
 *  `~/.claude`. Both are protected, not either-or: a seat that selects a profile
 *  dir still has a real `~/.claude` used by other profiles, and `--emit --out`
 *  into either truncates a settings file a session is reading. Same precedence
 *  as scripts/lib/autocompact-window.js (`env.CLAUDE_CONFIG_DIR` else
 *  `homedir/.claude`); the union is the conservative read of "never write the
 *  real config dir". `env` is injectable so a test can name a profile dir
 *  without mutating the process environment. */
function configDirs(env = process.env) {
  const dirs = [path.join(os.homedir(), '.claude')];
  const raw = typeof env.CLAUDE_CONFIG_DIR === 'string' ? env.CLAUDE_CONFIG_DIR : '';
  if (raw.trim()) {
    // Preserve the value AS GIVEN: the kernel resolves `..` AFTER following
    // each symlink, so collapsing `alias/../profile` (path.resolve) before
    // resolving names <cwd>/profile while the session actually reads the
    // alias target's parent — and `--emit --out` into the real profile's
    // settings.json would slip through. absoluteUnnormalized makes a
    // relative value absolute without touching `..`, so
    // resolveThroughSymlinks applies it in filesystem order. Trim only
    // decides "is it set" (whitespace-only = unset, autocompact-window
    // precedence); the path itself is never trimmed.
    const abs = path.isAbsolute(raw) ? raw : absoluteUnnormalized(raw);
    if (!dirs.some((dir) => normalizeForCompare(dir) === normalizeForCompare(abs))) dirs.push(abs);
  }
  return dirs;
}

/** True when `target` resolves inside a real Claude config dir (~/.claude, or
 *  the profile dir `CLAUDE_CONFIG_DIR` selects — see configDirs).
 *  Lexical comparison alone is bypassed by symlinks (a link pointing at
 *  ~/.claude, or ~/.claude itself being a symlink to a profile dir), so both
 *  sides are compared in lexical and realpath form, case-insensitively on
 *  darwin/win32. */
function isRealConfigPath(target, env = process.env) {
  const dirs = configDirs(env);
  // Cheap lexical pass on the normalized form; no filesystem access.
  const lexicalTarget = path.resolve(target);
  for (const configDir of dirs) {
    if (isWithinDir(lexicalTarget, configDir)) return true;
  }
  // Filesystem-order pass. `target` is passed through un-normalized on
  // purpose: the kernel resolves `..` AFTER following each symlink, so
  // <sandbox>/alias/../.claude/x.json lands in the real config dir even though
  // path.resolve() collapses it to <sandbox>/.claude/x.json. Normalizing here
  // would make the guard check a path the write never uses.
  const realTarget = resolveThroughSymlinks(target);
  if (!realTarget) return false;
  for (const configDir of dirs) {
    const realConfigDir = resolveThroughSymlinks(configDir);
    if (realConfigDir && isWithinDir(realTarget, realConfigDir)) return true;
    if (isWithinDir(realTarget, configDir)) return true;
  }
  return false;
}

/** True when `p` — or whatever it resolves to — is an existing file that more
 *  than one directory entry names. A hard link is a second name for the same
 *  inode, so no amount of path comparison can spot it, and writeFileSync
 *  truncates straight through it into whatever the other name is. */
function isHardLinked(p) {
  const resolved = resolveThroughSymlinks(p);
  if (!resolved) return false;
  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    return false; // nothing there: the write creates it, so there is nothing to alias
  }
  return st.nlink > 1;
}

function emitSettings(gates, role, out) {
  const overrides = roleOverrides(gates, role);
  const settings = { skillOverrides: overrides };
  const text = JSON.stringify(settings, null, 2) + '\n';
  if (out) {
    if (isRealConfigPath(out)) {
      fail(2, `refusing to write skillOverrides into the real Claude config dir: ${out} (use a sandbox config dir or --settings)`);
    }
    if (isHardLinked(out)) {
      fail(2, `refusing to write through a hard link: ${out} shares an inode with another file, so writing it would truncate that file too (use a fresh path, stdout, or --settings)`);
    }
    fs.writeFileSync(out, text, 'utf8');
    return { written_to: out };
  }
  process.stdout.write(text);
  return null;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv);
  } catch (error) {
    console.error(error.message);
    process.exit(exitCodeFor(error));
  }
  if (opts.help || !opts.mode) {
    console.log(HELP);
    process.exit(opts.help ? 0 : 2);
  }
  const rootDir = opts.rootDir || path.resolve(__dirname, '..');
  const gatesPath = opts.gatesPath || path.join(rootDir, 'config', 'skill-gates.json');
  try {
    const gates = loadGates(gatesPath);
    if (opts.mode === 'measure') {
      const report = measureAll(rootDir, gates);
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`skills on disk: ${report.skill_count}`);
        for (const row of Object.values(report.roles)) {
          console.log(
            `${row.role}: on=${row.on.length} off=${row.off.length} ` +
            `listing=${row.listing_bytes} bytes (${row.listing_chars} chars) ` +
            `full=${row.total_bytes} bytes saved=${row.saved_bytes} bytes`
          );
        }
      }
      process.exit(0);
    }
    if (opts.mode === 'emit') {
      if (!opts.role) fail(2, '--emit requires --role <foreman|implementer|main>');
      const result = emitSettings(gates, opts.role, opts.out);
      if (result) console.log(JSON.stringify(result));
      process.exit(0);
    }
    if (opts.mode === 'check') {
      const result = checkGates(rootDir, gates);
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.ok ? 0 : 1);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(exitCodeFor(error));
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  loadGates,
  loadSkillSizes,
  roleOverrides,
  computeRoleListing,
  measureAll,
  checkGates,
  isRealConfigPath,
  configDirs,
  splitLinkTarget,
  emitSettings,
  VALID_VALUES,
  REQUIRED_ROLES,
};
