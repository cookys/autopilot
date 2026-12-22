'use strict';
/*
 * personal-data-patterns.js — one pattern engine for personal data that must not enter a
 * tracked file. Shared by scripts/leak-guard.js (blocks) and scripts/lib/personal-data-redact.js
 * (rewrites). Node built-ins only.
 *
 * Categories (also the category names a leak-guard registry entry uses):
 *   home_path       /home/<user>, /Users/<user>   (user name must not start with ".");
 *                   also the flattened Claude Code project-dir form  -home-<user>-
 *   tmp_claude_path /tmp/claude-<digits>
 *   run_user_path   /run/user/<digits>
 *   host            local hostname + the per-user fleet host list outside the repo:
 *                   $AUTOPILOT_LEAK_GUARD_HOSTS if set, else ~/.autopilot/leak-guard-hosts.json
 *                   (shape {"strong":[...],"contextual":[...]}; example with fake names at
 *                   scripts/lib/leak-guard-hosts.example.json). When that file is missing, runs
 *                   with the local hostname only and writes one stderr line naming the expected
 *                   path; an unreadable or malformed file fails closed (exit 2 in CLI callers).
 *                   Ordinary words (e.g. alpha, beta, testnode) count ONLY in a host context:
 *                   "@name", "ssh name", "name:" not followed by a digit, "/name/" not under
 *                   local|opt|lib|usr|share, "name.local", "cookys-name".
 *   private_ip      10/8, 172.16/12, 192.168/16, 100.64/10
 *   secret          the credential prefixes of hooks/_shared/secret-patterns.js (reused, not copied)
 *   email           an e-mail address, except noreply@anthropic.com, the example.com/.org/.net
 *                   domains, and domains whose last label is invalid or test (RFC 2606)
 *   env_file        a file NAMED ".env" or "*.env" (file-name check, see isEnvFileName)
 *
 * There is deliberately no benign-list here: a false positive is handled by a per-file
 * registry entry in leak-guard, never by teaching this module to look away.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
function secretPatterns() {
  return require('../../hooks/_shared/secret-patterns').patterns;
}

const CATEGORIES = ['home_path', 'tmp_claude_path', 'run_user_path', 'host', 'private_ip', 'secret', 'email', 'env_file'];

const PLACEHOLDER = {
  home_path: '$HOME',
  tmp_claude_path: ['', 'tmp', 'claude-<uid>'].join('/'), // the text a redacted path becomes, not a temp-root use
  run_user_path: '/run/user/<uid>',
  home_flat: '-home-<user>-',
  email: '<email>',
  host: '<host>',
  private_ip: '<private-ip>',
  secret: '<redacted-secret>',
};

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hostsFilePath() {
  const envPath = process.env.AUTOPILOT_LEAK_GUARD_HOSTS;
  if (typeof envPath === 'string' && envPath.trim() !== '') return envPath.trim();
  return path.join(os.homedir(), '.autopilot', 'leak-guard-hosts.json');
}

function loadHosts() {
  const file = hostsFilePath();
  let strong = [];
  let contextual = [];
  let raw = null;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      process.stderr.write(`leak-guard: host list not found at ${file}; running with local hostname only\n`);
    } else {
      throw new Error(`host list unreadable: ${file} (${(e && (e.code || e.message)) || e})`);
    }
  }
  if (raw !== null) {
    let j;
    try {
      j = JSON.parse(raw);
    } catch (e) {
      throw new Error(`host list is not valid JSON: ${file} (${e.message})`);
    }
    if (
      !j ||
      typeof j !== 'object' ||
      Array.isArray(j) ||
      !Array.isArray(j.strong) ||
      !Array.isArray(j.contextual) ||
      !j.strong.every((s) => typeof s === 'string' && s.trim() !== '') ||
      !j.contextual.every((s) => typeof s === 'string' && s.trim() !== '')
    ) {
      throw new Error(`host list malformed: ${file} needs {"strong":[...],"contextual":[...]} of non-empty strings`);
    }
    strong = j.strong.slice();
    contextual = j.contextual.slice();
  }
  const local = os.hostname().split('.')[0];
  if (local.length >= 4 && local.toLowerCase() !== 'localhost') {
    // A name with a digit, hyphen or underscore is distinctive: match it anywhere. A plain word (a machine
    // named like a common English word) would block every added use of that word, so it only counts in a
    // host context (lowercase, like the other contextual names).
    if (/[-0-9_]/.test(local)) strong.push(local);
    else contextual.push(local.toLowerCase());
  }
  return { strong: [...new Set(strong)], contextual: [...new Set(contextual)] };
}

const MAIL_OK_DOMAINS = new Set(['example.com', 'example.org', 'example.net']);
const MAIL_OK_TLDS = new Set(['invalid', 'test']);
function isReportableEmail(s) {
  const low = s.toLowerCase();
  if (low === 'noreply@anthropic.com') return false;
  const domain = low.slice(low.lastIndexOf('@') + 1);
  if (MAIL_OK_DOMAINS.has(domain)) return false;
  return !MAIL_OK_TLDS.has(domain.slice(domain.lastIndexOf('.') + 1));
}

function isPrivateIp(s) {
  const o = s.split('.').map(Number);
  if (o.length !== 4 || o.some((n) => !(n >= 0 && n <= 255))) return false;
  if (o[0] === 10) return true;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
  if (o[0] === 192 && o[1] === 168) return true;
  if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true;
  return false;
}

let CACHE = null;
function rules() {
  if (CACHE) return CACHE;
  const { strong, contextual } = loadHosts();
  const list = [
    { kind: 'home_path', category: 'home_path', re: /(?<![A-Za-z0-9_.-])\/(?:home|Users)\/(?!\.)[A-Za-z0-9_][A-Za-z0-9._-]*/g },
    { kind: 'home_flat', category: 'home_path', re: /(?<![A-Za-z0-9_])-(?:home|Users)-(?!\.)[A-Za-z0-9_]+-/g },
    { kind: 'tmp_claude_path', category: 'tmp_claude_path', re: /(?<![A-Za-z0-9_.-])\/tmp\/claude-\d+/g },
    { kind: 'run_user_path', category: 'run_user_path', re: /(?<![A-Za-z0-9_.-])\/run\/user\/\d+/g },
  ];
  if (strong.length > 0) {
    const S = strong.map(escapeRe).join('|');
    // a hyphenated token that contains a strong name goes whole: <user>-<fleet-name> -> <host>
    list.push({ kind: 'host_strong', category: 'host', re: new RegExp(`(?<![A-Za-z0-9_])(?:[A-Za-z0-9_]+-)*(?:${S})(?:-[A-Za-z0-9_]+)*(?![A-Za-z0-9_])`, 'gi') });
  }
  if (contextual.length > 0) {
    const C = contextual.map(escapeRe).join('|');
    // contextual names: case-sensitive lowercase, so an uppercase acronym never matches
    list.push(
      { kind: 'host_at', category: 'host', re: new RegExp(`(?<=@)(?:${C})(?![A-Za-z0-9_-])`, 'g') },
      { kind: 'host_ssh', category: 'host', re: new RegExp(`(?<=\\bssh\\s+(?:[\\w.-]+@)?)(?:${C})(?![A-Za-z0-9_-])`, 'g') },
      { kind: 'host_colon', category: 'host', re: new RegExp(`(?<![A-Za-z0-9_./-])(?:${C})(?=:(?!\\d))`, 'g') },
      { kind: 'host_seg', category: 'host', re: new RegExp(`(?<!(?:local|opt|lib|usr|share)\\/)(?<=\\/)(?:${C})(?=\\/)`, 'g') },
      { kind: 'host_dotlocal', category: 'host', re: new RegExp(`(?<![A-Za-z0-9_./-])(?:${C})(?=\\.local\\b)`, 'g') },
      { kind: 'host_cookys', category: 'host', re: new RegExp(`(?<![A-Za-z0-9_])cookys-(?:${C})(?![A-Za-z0-9_])`, 'g') },
    );
  }
  list.push(
    { kind: 'email', category: 'email', re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g, accept: isReportableEmail },
    { kind: 'private_ip', category: 'private_ip', re: /(?<![0-9.])(?:\d{1,3}\.){3}\d{1,3}(?![0-9]|\.\d)/g, accept: isPrivateIp },
  );
  for (const { name, pattern } of secretPatterns()) {
    list.push({ kind: `secret:${name}`, category: 'secret', re: new RegExp(pattern.source, 'g') });
  }
  CACHE = list;
  return list;
}

/**
 * Find every personal-data hit in a text. Overlaps are resolved: the earliest start wins,
 * then the longest, so a hit is reported and replaced exactly once.
 * @param {string} text
 * @param {Set<string>|string[]|null} [categories]
 * @returns {Array<{category:string,kind:string,index:number,length:number,match:string}>}
 */
function findAll(text, categories = null) {
  const catSet = categories ? (categories instanceof Set ? categories : new Set(categories)) : null;
  const raw = [];
  for (const r of rules()) {
    if (catSet && !catSet.has(r.category)) continue;
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(text)) !== null) {
      if (m[0].length === 0) { r.re.lastIndex += 1; continue; }
      if (r.accept && !r.accept(m[0])) continue;
      raw.push({ category: r.category, kind: r.kind, index: m.index, length: m[0].length, match: m[0] });
    }
  }
  raw.sort((a, b) => a.index - b.index || b.length - a.length);
  const out = [];
  let end = -1;
  for (const h of raw) {
    if (h.index < end) continue;
    out.push(h);
    end = h.index + h.length;
  }
  return out;
}

/** True when a hit shares a character with a hit of a category outside `categories`: replacing it would alter that one. */
function overlapsExcluded(text, hit, categories) {
  if (!categories) return false;
  const kept = new Set(categories);
  const others = CATEGORIES.filter((c) => !kept.has(c));
  if (others.length === 0) return false;
  return findAll(text, others).some((o) => o.index < hit.index + hit.length && hit.index < o.index + o.length);
}

/**
 * Replace every hit with its placeholder. When one line carries 2+ DISTINCT host names they become
 * <host-a>, <host-b>, ... in order of first appearance (a repeat reuses its letter); a single host stays <host>.
 * @param {string} text
 * @param {Set<string>|string[]|null} [categories] same filter as findAll; omitted means every category.
 *        A hit whose category is excluded is left byte-identical.
 */
function redact(text, categories = null) {
  const hits = findAll(text, categories).filter((h) => !overlapsExcluded(text, h, categories));
  const lineOf = (i) => text.lastIndexOf('\n', i - 1) + 1;
  const perLine = new Map();
  for (const h of hits) {
    if (h.category !== 'host') continue;
    const ln = lineOf(h.index);
    if (!perLine.has(ln)) perLine.set(ln, new Map());
    const m = perLine.get(ln);
    const key = h.match.toLowerCase();
    if (!m.has(key)) m.set(key, m.size);
  }
  // a, b ... z, aa, ab ... (bijective base 26): every index gets its own label, no collision past 26
  const letter = (n) => {
    let s = '';
    for (let k = n + 1; k > 0; k = Math.floor((k - 1) / 26)) s = String.fromCharCode(97 + ((k - 1) % 26)) + s;
    return s;
  };
  let out = '';
  let pos = 0;
  for (const h of hits) {
    let ph = PLACEHOLDER[h.kind] || PLACEHOLDER[h.category];
    if (h.category === 'host') {
      const m = perLine.get(lineOf(h.index));
      if (m.size > 1) ph = `<host-${letter(m.get(h.match.toLowerCase()))}>`;
    }
    out += text.slice(pos, h.index) + ph;
    pos = h.index + h.length;
  }
  out += text.slice(pos);
  return { text: out, hits };
}

/** ".env" or "*.env" by base name. */
function isEnvFileName(p) {
  const base = String(p).split('/').pop();
  return base === '.env' || base.endsWith('.env');
}

// Text the repo's own producers write into tracked records. No internal name is listed here (public repo): seat
// addresses and decision card ids are matched by shape; host names and internal repo names come from the per-user
// list outside the repo ("strong"/"contextual" hosts, plus an optional "repos" array).
// "<ns>/role/<member>" carries no host name and is read back as the reporter's address, so it stays.
const SEAT_ADDR_RE = /(?<![A-Za-z0-9_.-])cookys\/(?!role\/)(?:[A-Za-z0-9_.-]+|<host>)\/(?=[A-Za-z0-9_-]*--)/g;
// "key:card:<id>" tags are idempotency keys: the ':' lookbehind leaves them.
const CARD_ID_RE = /(?<![A-Za-z0-9_:/-])d-[0-9a-f]{8}(?![A-Za-z0-9_-])/g;

function repoNames() {
  let j;
  try {
    j = JSON.parse(fs.readFileSync(hostsFilePath(), 'utf8'));
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  const repos = j.repos === undefined ? [] : j.repos;
  if (!Array.isArray(repos) || !repos.every((s) => typeof s === 'string' && s.trim() !== '')) {
    throw new Error('host list malformed: "repos" needs an array of non-empty strings');
  }
  return repos;
}

/**
 * Replace seat addresses, decision card ids and listed internal repo names. A repo name inside an identifier or a
 * path (name-collect.sh, name/bin, NAME_DIR) is left, so code references stay valid.
 */
function scrubInternal(text) {
  let out = String(text).replace(SEAT_ADDR_RE, 'user/<host>/').replace(CARD_ID_RE, '<card>');
  const names = repoNames();
  if (names.length > 0) {
    const R = names.map(escapeRe).join('|');
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_./-])(?:${R})(?![A-Za-z0-9_/]|-(?!-)|\\.[A-Za-z0-9])`, 'gi'), '<repo>');
  }
  return out;
}

const SERIAL_RE = /\b(?:serial(?:[ _-]?(?:no|number|num))?|s\/n|service[ _-]?tag)\b\s*[:=#]?\s*([A-Za-z0-9][A-Za-z0-9-]{5,})/gi;

/** True when text names a host serial number / service tag (the value must contain a digit). Not part of findAll. */
function hasHostSerial(text) {
  for (const m of String(text).matchAll(SERIAL_RE)) if (/\d/.test(m[1])) return true;
  return false;
}

module.exports = { CATEGORIES, PLACEHOLDER, scrubInternal, findAll, redact, overlapsExcluded, isEnvFileName, isPrivateIp, rules, hostsFilePath, hasHostSerial };
