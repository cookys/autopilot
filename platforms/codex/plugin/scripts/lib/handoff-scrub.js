'use strict';
/**
 * handoff-scrub: scan (never mask) the text fields that leave the machine-written part of a handoff.
 * Hits: full-word host names, full four-octet IPv4 (covers RFC1918 and link-local), /home/<user>.
 * scan() returns a list of { field, kind, match, line, col }; the caller rejects the handoff and prints them.
 * Host names: os.hostname(), $AUTOPILOT_SCRUB_HOSTS (comma list), and <name>.local|lan|internal|home|corp.
 * Not hits: ~/.local/state/autopilot, settings.local.json, 10.2.1, 3.0.0-alpha.7.
 */
const os = require('os');

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function hostNames(env) {
  const names = new Set();
  const own = String(os.hostname() || '').split('.')[0];
  if (own.length >= 3) names.add(own);
  for (const n of String(env.AUTOPILOT_SCRUB_HOSTS || '').split(',')) if (n.trim().length >= 3) names.add(n.trim());
  return [...names];
}

function patterns(env) {
  const list = [
    ['ipv4', /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\w]|\.\w)/g],
    ['home_path', /\/home\/[A-Za-z0-9._-]+/g],
    ['host_suffix', /(?<![\w.\/-])[A-Za-z0-9][A-Za-z0-9-]*\.(?:local|lan|internal|home|corp)(?![\w-]|\.\w)/gi],
  ];
  const hosts = hostNames(env);
  if (hosts.length) list.push(['hostname', new RegExp(`(?<![\\w.-])(?:${hosts.map(esc).join('|')})(?![\\w-])`, 'gi')]);
  return list;
}

function scan(text, field, env = process.env) {
  const hits = [];
  const lines = String(text || '').split('\n');
  const pats = patterns(env);
  lines.forEach((line, i) => {
    for (const [kind, re] of pats) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line))) hits.push({ field, kind, match: m[0], line: i + 1, col: m.index + 1 });
    }
  });
  return hits;
}

const format = (hits) => hits.map((h) => `${h.field}:${h.line}:${h.col} ${h.kind} "${h.match}"`).join('\n');

module.exports = { scan, format };
