'use strict';
/**
 * chain-command — the ONE parser for a hooks.json command that runs hooks/post-tool-chain.js (BL-0241 guard port).
 *
 * Used by scripts/check-hook-inventory.js, scripts/hook-harness-matrix.js and src/engine/profile-payload.js, so
 * the three cannot disagree about which stems a chain registration hosts. Node built-ins only; scripts/ and src/
 * are both mirrored into the Codex package, so this file runs there too (hooks/ is not mirrored, so the member
 * list is NOT read here: callers that need it read hooks/post-tool-chain-lib.js, the single source of MEMBERS).
 *
 * parseChainCommand(cmd) -> null   when the executed script is neither post-tool-chain.js, stop-aggregator.js (M0) nor subagent-start-chain.js (each carries chain: <name>)
 *                        -> { members: [stem, ...] }  ordered, as written on the command line
 *                        -> throws Error              when it IS the chain but cannot be read with certainty
 *                           (unterminated quote, unquoted shell operator, no member named, bad member token).
 * It never falls back to a default member list: a chain command that cannot be parsed is an error, because a
 * silent default would credit hooks to the chain that the registration does not name.
 */
const path = require('path');

// POSIX-ish word splitting: whitespace separates words; '...' is literal; "..." honours \" \\ \$ \` ; a bare \x is x.
// Unquoted ; & | < > ` ( ) are flagged (a hook command with a pipe or redirect is not a plain argv).
function tokenize(cmd) {
  const tokens = [];
  let cur = null;
  let unsafe = false;
  const s = String(cmd);
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === '\'') {
      const j = s.indexOf('\'', i + 1);
      if (j < 0) throw new Error('unterminated single quote');
      cur = (cur || '') + s.slice(i + 1, j);
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      let acc = '';
      for (; j < s.length && s[j] !== '"'; j += 1) {
        if (s[j] === '\\' && j + 1 < s.length && '"\\$`'.includes(s[j + 1])) j += 1;
        acc += s[j];
      }
      if (j >= s.length) throw new Error('unterminated double quote');
      cur = (cur || '') + acc;
      i = j;
    } else if (c === '\\') {
      if (i + 1 >= s.length) throw new Error('trailing backslash');
      i += 1;
      cur = (cur || '') + s[i];
    } else if (/\s/.test(c)) {
      if (cur !== null) { tokens.push(cur); cur = null; }
    } else {
      if (';&|<>`()'.includes(c)) unsafe = true;
      cur = (cur || '') + c;
    }
  }
  if (cur !== null) tokens.push(cur);
  return { tokens, unsafe };
}

const STEM = /^[A-Za-z0-9_-]+$/;

function parseChainCommand(cmd) {
  let parsed;
  try { parsed = tokenize(cmd); } catch (e) {
    // an unreadable command is only an error when it plausibly is the chain
    if (/post-tool-chain|stop-aggregator|subagent-start-chain/.test(String(cmd))) throw new Error(`chain command cannot be parsed (${e.message}): ${cmd}`);
    return null;
  }
  const { tokens, unsafe } = parsed;
  if (tokens.length === 0) return null;
  let at = 0;
  if (path.basename(tokens[0]) === 'node') {
    at = 1;
    while (at < tokens.length && tokens[at].startsWith('-')) at += 1;
  }
  const script = at < tokens.length ? path.basename(tokens[at]) : '';
  if (script !== 'post-tool-chain.js' && script !== 'stop-aggregator.js' && script !== 'subagent-start-chain.js') return null;
  const name = script.replace(/\.js$/, '');
  if (unsafe) throw new Error(`${name} command uses shell syntax this parser does not interpret: ${cmd}`);
  let members = tokens.slice(at + 1);
  // `post-tool-chain.js --parallel <stem>...`: same chain, members run in parallel from PARALLEL_MEMBERS.
  // `--pre <stem>...`: the PreToolUse form of the same executor (PRE_MEMBERS).
  const pre = name === 'post-tool-chain' && members[0] === '--pre';
  const parallel = pre || (name === 'post-tool-chain' && members[0] === '--parallel');
  if (parallel) members = members.slice(1);
  if (members.length === 0) throw new Error(`${name} command names no members (a registration must list them): ${cmd}`);
  for (const m of members) if (!STEM.test(m)) throw new Error(`${name} member token "${m}" is not a hook stem: ${cmd}`);
  // post-tool-chain keeps its original shape; the Stop aggregator (M0) is told apart by `chain`.
  if (pre) return { members, parallel: true, pre: true };
  if (parallel) return { members, parallel: true };
  return name === 'post-tool-chain' ? { members } : { members, chain: name }; // stop-aggregator and subagent-start-chain carry their name
}

// `sh <p>hooks/fleet-hook-run.sh <name> [args]` runs hooks/<name>.js (the wrapper's node fallback). Readers of
// hooks.json command strings unwrap first, so a wrapped hook is still counted as <name>.
// `sh <p>hooks/stop-aggregator-prefilter.sh <stem>...` is the Stop pre-filter in front of
// hooks/stop-aggregator.js: it execs the aggregator with the surviving stems (the full argv on
// any doubt), so the line unwraps to the same node command and still counts as the chain.
// `sh <p>hooks/dirty-protected-paths.sh` is the pure-sh prefilter in front of
// hooks/dirty-protected-paths.js (01M9V94HT5PSXH5PH9X1P428SF): it execs the .js with the
// original stdin on every path it cannot prove silent, so the line unwraps to the same
// node command and still counts as the hook.
// `sh <p>hooks/pm-intake-a.sh` is the pure-sh PM-seat prefilter in front of
// hooks/pm-intake-a.js: it execs the .js with the original stdin unless the seat is
// not PM, so the line unwraps to the same node command and still counts as the hook.
// A Stop/SubagentStop sh wiring may carry an inline missing-file let-through in front
// (01MAKP7V4X40WFAHKSXPHECZT1): `f=<p>/hooks/<stem>.sh;[ -f "$f" ]|| { …; exit 0; }; exec sh "$f" [args]`.
// The check lives in the command string itself (the wrapper may be missing too), so the
// guard prefix is stripped and the line unwraps to the bare `sh <p>/hooks/<stem>.sh [args]`
// form the branches below already understand. The shape is pinned: a mutated guard is not
// stripped and is returned as written (a reader that cannot read it with certainty must not
// re-credit it as the prefilter's node form).
function unwrapHookCommand(cmd) {
  if (typeof cmd !== 'string') return '';
  // Strip the guard prefix, then fall through: the rest of the pipeline must see the bare
  // `sh <path>/<stem>.sh [args]` form so the prefilter branches below still apply.
  const mg = cmd.match(/^(\s*)f=([^\s;]+);\[ -f "\$f" \]\|\| \{[\s\S]*; exit 0; \}; exec sh "\$f"([\s\S]*)$/);
  if (mg) cmd = `${mg[1]}sh ${mg[2]}${mg[3]}`;
  const pf = cmd.match(/^(\s*)sh\s+("(?:[^"]*\/)?hooks\/stop-aggregator-prefilter\.sh"|(?:[^\s"]*\/)?hooks\/stop-aggregator-prefilter\.sh)([\s\S]*)$/);
  if (pf) return `${pf[1]}node ${pf[2].replace('hooks/stop-aggregator-prefilter.sh', 'hooks/stop-aggregator.js')}${pf[3]}`;
  // `sh <p>hooks/per-turn-gate-subagent.sh` is the pure-sh prefilter in front of
  // hooks/per-turn-gate.js on SubagentStop (01MAMBYYHVJHKS97K6BDK39DBR): it execs the hook
  // with the original stdin whenever a gate file may exist, so the line unwraps to the same
  // node command and still counts as the hook.
  const ps = cmd.match(/^(\s*)sh\s+("(?:[^"]*\/)?hooks\/per-turn-gate-subagent\.sh"|(?:[^\s"]*\/)?hooks\/per-turn-gate-subagent\.sh)([\s\S]*)$/);
  if (ps) return `${ps[1]}node ${ps[2].replace('hooks/per-turn-gate-subagent.sh', 'hooks/per-turn-gate.js')}${ps[3]}`;
  const dt = cmd.match(/^(\s*)sh\s+("(?:[^"]*\/)?hooks\/dirty-protected-paths\.sh"|(?:[^\s"]*\/)?hooks\/dirty-protected-paths\.sh)([\s\S]*)$/);
  if (dt) return `${dt[1]}node ${dt[2].replace('hooks/dirty-protected-paths.sh', 'hooks/dirty-protected-paths.js')}${dt[3]}`;
  const pi = cmd.match(/^(\s*)sh\s+("(?:[^"]*\/)?hooks\/pm-intake-a\.sh"|(?:[^\s"]*\/)?hooks\/pm-intake-a\.sh)([\s\S]*)$/);
  if (pi) return `${pi[1]}node ${pi[2].replace('hooks/pm-intake-a.sh', 'hooks/pm-intake-a.js')}${pi[3]}`;
  // `sh <p>hooks/opt-in-multiplexer-stop.sh` is the pure-sh gate in front of
  // `hooks/opt-in-multiplexer.js Stop` (01MA6CR59EE13MR5XBR6A7CWF4): it starts the
  // multiplexer with the original stdin whenever the Stop table is not provably idle, so
  // the line unwraps to the same node command and the multiplexer's per-event member
  // expansion in check-hook-inventory.js still applies.
  const om = cmd.match(/^(\s*)sh\s+("(?:[^"]*\/)?hooks\/opt-in-multiplexer-stop\.sh"|(?:[^\s"]*\/)?hooks\/opt-in-multiplexer-stop\.sh)([\s\S]*)$/);
  if (om) return `${om[1]}node ${om[2].replace('hooks/opt-in-multiplexer-stop.sh', 'hooks/opt-in-multiplexer.js')}${om[3]}`;
  // `sh <p>hooks/unmerged-ship-advisory.sh` is the pure-sh throttle pre-filter in front of
  // hooks/unmerged-ship-advisory.js (01MA6CR59EE13MR5XBR6A7CWF4): it exits before node while
  // the 15-minute stamp is fresh and pipes the original stdin to node otherwise, so the line
  // unwraps to the same node command and still counts as the hook.
  const ua = cmd.match(/^(\s*)sh\s+("(?:[^"]*\/)?hooks\/unmerged-ship-advisory\.sh"|(?:[^\s"]*\/)?hooks\/unmerged-ship-advisory\.sh)([\s\S]*)$/);
  if (ua) return `${ua[1]}node ${ua[2].replace('hooks/unmerged-ship-advisory.sh', 'hooks/unmerged-ship-advisory.js')}${ua[3]}`;
  const direct = cmd.match(/^(\s*)q="\$\{FLEET_HOOKQ_BIN:-[^"]*\/fleet-hookq\}";\s*if \[\s*"\$\{AUTOPILOT_HOOKQ:-1\}" = 0 \]\s*\|\|\s*\[\s*"\$\{FLEET_HOOK_OFF:-\}" = 1 \]\s*\|\|\s*\[\s*!\s*-x\s*"\$q"\s*\];\s*then exec sh \$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/fleet-hook-run\.sh [A-Za-z0-9_-]+;\s*fi;\s*p=\$\(timeout -k 0\.2 0\.5 "\$q" --capabilities <\/dev\/null 2>\/dev\/null\);\s*s=\$\?;\s*if \[\s*"\$s" -ne 0\s*\];\s*then export AUTOPILOT_HOOKQ=0;\s*export FLEET_HOOK_RUN_BUDGET_MS=1900;\s*exec sh \$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/fleet-hook-run\.sh [A-Za-z0-9_-]+;\s*fi;\s*\[\s*"\$p"\s*=\s*wrapper-duties\/1\s*\]\s*\|\|\s*\{\s*export AUTOPILOT_HOOKQ=0;\s*(?:^|[\s;&|({])exec sh \$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/fleet-hook-run\.sh [A-Za-z0-9_-]+;\s*\};\s*i=\$\(cat; printf \.\);\s*i=\$\{i%\.\};\s*printf %s "\$i"\s*\|\s*timeout -k 0\.2 1\.8 "\$q"\s+([A-Za-z0-9_-]+)(?=[\s;])([^;]*);\s*r=\$\?;\s*case \$r in 0\|2\) exit \$r;; esac;/);
  if (direct) {
    const args = direct[3].trim();
    return `${direct[1]}node \${CLAUDE_PLUGIN_ROOT}/hooks/${direct[2]}.js${args ? ` ${args}` : ''}`;
  }
  const match = cmd.match(/^(\s*)sh\s+("(?:[^"]*\/)?hooks\/fleet-hook-run\.sh"|(?:[^\s"]*\/)?hooks\/fleet-hook-run\.sh)\s+([A-Za-z0-9_-]+)(?=\s|$)([\s\S]*)$/);
  if (!match) return cmd;
  const script = match[2].replace('hooks/fleet-hook-run.sh', `hooks/${match[3]}.js`);
  return `${match[1]}node ${script}${match[4]}`;
}

module.exports = { parseChainCommand, tokenize, unwrapHookCommand };
