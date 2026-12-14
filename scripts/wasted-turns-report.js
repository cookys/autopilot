#!/usr/bin/env node
'use strict';

/**
 * wasted-turns-report.js — measure wasted turns (whiff) and context cost from
 * Claude Code session transcripts.
 *
 * Modes:
 *   --self (default)                 This seat only. Reads one transcript directory:
 *                                    the seat's project_dir from seat-decl when that
 *                                    row names one, otherwise CLAUDE_PROJECT_DIR, otherwise
 *                                    cwd. Encoded as ~/.claude/projects/<slug>/. Never scans
 *                                    other projects on the same OS account.
 *                                    Refuses (exit 4, no transcript read) when the current
 *                                    OS account is an operator account, or when --seat is
 *                                    operator_only. --aggregate and --usage-only do not refuse.
 *   --usage-only --transcript <path> Other seat: usage fields + timestamp only
 *   --aggregate <dir>                Rank seat JSONs in <dir> (autopilot.wasted-turns.rank/1)
 *
 * Options:
 *   --window <days>                  Lookback window in days (default: 7)
 *   --out <path>                     Write JSON output to <path>
 *   --top <N>                        Top N seats in --aggregate (default: 10)
 *   --hit-factor <num>               Cache-hit cost multiplier (default: 0.10)
 *   --miss-factor <num>              Cache-miss cost multiplier (default: 2.0)
 *   --seat <label>                   Seat label in output JSON
 *   --seat-decl <path>               seat-decl.tsv (else AUTOPILOT_SEAT_DECL). operator_only column.
 *   --refuse-log <path>              On --self refuse, append one JSON line (default: no file)
 *   --now <ISO>                      Override current timestamp (for testing)
 *   --help                           Show this help
 *
 * Operator accounts: os.userInfo().username is listed in
 * hooks/claude-home-redline-accounts.json "accounts", or in
 * AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS (colon-separated). "*" means every account.
 * operator_only: seat-decl column yes/true/1/y (see scripts/lib/seat-decl.js). "-" is not.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { readSeatDecl } = require('./lib/seat-decl.js');
const {
  DEFAULT_HIT_FACTOR,
  DEFAULT_MISS_FACTOR,
  toTaipeiIso,
  projectUsageOnlyStream,
  classifyTranscriptStream,
} = require('./lib/wasted-turns-classify.js');

function printHelp() {
  process.stdout.write(
    'Usage: wasted-turns-report.js [--self | --usage-only --transcript <path> | --aggregate <dir>]\n' +
    '  --window <days>       Lookback window in days (default: 7)\n' +
    '  --out <path>          Write JSON output to <path>\n' +
    '  --top <N>             Top N seats in --aggregate (default: 10)\n' +
    '  --hit-factor <num>    Cache-hit multiplier (default: 0.10)\n' +
    '  --miss-factor <num>   Cache-miss multiplier (default: 2.0)\n' +
    '  --seat <label>        Seat label\n' +
    '  --seat-decl <path>    seat-decl.tsv for the operator_only check\n' +
    '  --refuse-log <path>   Append one JSON line when --self refuses\n' +
    '  --now <ISO>           Override current time\n' +
    '  --self reads only this seat project transcript dir and refuses operator accounts\n' +
    '  and operator_only seats (exit 4). --aggregate and --usage-only are unchanged.\n'
  );
}

function parseArgs(argv) {
  const opts = {
    mode: 'self',
    transcript: null,
    aggregateDir: null,
    windowDays: 7,
    out: null,
    top: 10,
    hitFactor: DEFAULT_HIT_FACTOR,
    missFactor: DEFAULT_MISS_FACTOR,
    seat: process.env.FLEET_SEAT || os.hostname() || 'self',
    seatDecl: null,
    refuseLog: null,
    nowMs: Date.now(),
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (a === '--self') {
      opts.mode = 'self';
    } else if (a === '--usage-only') {
      opts.mode = 'usage-only';
    } else if (a === '--transcript' && i + 1 < argv.length) {
      opts.transcript = argv[++i];
    } else if (a === '--aggregate' && i + 1 < argv.length) {
      opts.mode = 'aggregate';
      opts.aggregateDir = argv[++i];
    } else if (a === '--window' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) throw new Error('Invalid --window');
      opts.windowDays = n;
    } else if (a === '--out' && i + 1 < argv.length) {
      opts.out = argv[++i];
    } else if (a === '--top' && i + 1 < argv.length) {
      const n = parseInt(argv[++i], 10);
      if (!Number.isFinite(n) || n <= 0) throw new Error('Invalid --top');
      opts.top = n;
    } else if (a === '--hit-factor' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) throw new Error('Invalid --hit-factor');
      opts.hitFactor = n;
    } else if (a === '--miss-factor' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) throw new Error('Invalid --miss-factor');
      opts.missFactor = n;
    } else if (a === '--seat' && i + 1 < argv.length) {
      opts.seat = argv[++i];
    } else if (a === '--seat-decl' && i + 1 < argv.length) {
      opts.seatDecl = argv[++i];
    } else if (a === '--refuse-log' && i + 1 < argv.length) {
      opts.refuseLog = argv[++i];
    } else if (a === '--now' && i + 1 < argv.length) {
      const ms = Date.parse(argv[++i]);
      if (!Number.isFinite(ms)) throw new Error('Invalid --now');
      opts.nowMs = ms;
    } else {
      throw new Error(`Unknown or incomplete argument: ${a}`);
    }
  }
  return opts;
}

function redlineAccounts() {
  const env = process.env.AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS;
  if (env !== undefined) return env.split(path.delimiter).filter(Boolean);
  try {
    const file = path.join(__dirname, '..', 'hooks', 'claude-home-redline-accounts.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(j.accounts)) return j.accounts.map(String);
  } catch { /* unreadable list: no operator-account match */ }
  return [];
}

function isOperatorAccount(username) {
  const accounts = redlineAccounts();
  return accounts.includes('*') || accounts.includes(username);
}

// seat-decl stores "-" as null. A set operator_only cell is yes/true/1/y.
function isOperatorOnlyValue(value) {
  if (value == null) return false;
  return /^(1|y|yes|true)$/i.test(String(value).trim());
}

function loadSeatRows(declPath) {
  if (!declPath) return [];
  try {
    return readSeatDecl(declPath);
  } catch {
    return [];
  }
}

function matchingSeatRows(rows, seat) {
  const named = rows.filter((r) => r.seat === seat);
  const host = os.hostname();
  const here = named.filter((r) => r.host === host);
  return here.length ? here : named;
}

function isOperatorOnlySeat(seat, declPath) {
  if (!seat) return false;
  return matchingSeatRows(loadSeatRows(declPath), seat).some((r) => isOperatorOnlyValue(r.operator_only));
}

function seatDeclPath(opts) {
  return opts.seatDecl || process.env.AUTOPILOT_SEAT_DECL || null;
}

function projectSlug(dir) {
  return path.resolve(dir).replace(/[^a-zA-Z0-9]/g, '-');
}

// One directory: seat project_dir when the decl names it, else this project.
function selfProjectRoot(opts) {
  const rows = matchingSeatRows(loadSeatRows(seatDeclPath(opts)), opts.seat);
  const named = rows.find((r) => r.project_dir);
  if (named) return named.project_dir;
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

function selfTranscriptDir(opts) {
  // A seat whose config dir is a profile dir keeps its transcripts there, not under the default dir.
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(configDir, 'projects', projectSlug(selfProjectRoot(opts)));
}

// --self default scan: this seat's project directory only. A session id is
// resolved inside that directory, not across every project on the account.
function findSelfTranscripts(windowFromMs, opts) {
  const dirPath = selfTranscriptDir(opts);
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
  if (sessionId) {
    const one = path.join(dirPath, `${sessionId}.jsonl`);
    try {
      if (fs.statSync(one).isFile()) return [one];
    } catch { /* not in this seat's project */ }
    return [];
  }
  const found = [];
  let files = [];
  try { files = fs.readdirSync(dirPath); } catch { return []; }
  for (const f of files) {
    if (!f.endsWith('.jsonl')) continue;
    const full = path.join(dirPath, f);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.mtimeMs >= windowFromMs) found.push(full);
    } catch { /* skip */ }
  }
  return found;
}

function refuseSelf(opts, reason) {
  const account = os.userInfo().username;
  const line = `wasted-turns: refused account=${account} reason=${reason}`;
  process.stderr.write(`${line}\n`);
  if (opts.refuseLog) {
    fs.mkdirSync(path.dirname(path.resolve(opts.refuseLog)), { recursive: true });
    fs.appendFileSync(opts.refuseLog, `${JSON.stringify(line)}\n`, 'utf8');
  }
  process.exit(4);
}

function runAggregate(dir, topN) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  const rows = [];
  let fleetTurns = 0;
  let fleetWhiffTurns = 0;
  let fleetCostHit = 0;
  let fleetCostMiss = 0;

  for (const f of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch {
      continue;
    }
    if (!data || data.schema !== 'autopilot.wasted-turns/1') continue;
    if (data.mode !== 'self' || !data.whiff) continue;

    const cats = ['stop_block', 'hook_block', 'help_lookup', 'error_retry'];
    let seatCostHit = 0;
    let seatCostMiss = 0;
    for (const c of cats) {
      if (data.whiff[c]) {
        seatCostHit += Number(data.whiff[c].cost_hit || 0);
        seatCostMiss += Number(data.whiff[c].cost_miss || 0);
      }
    }

    fleetTurns += Number(data.turns_total || 0);
    fleetWhiffTurns += Number(data.whiff_turns || 0);
    fleetCostHit += seatCostHit;
    fleetCostMiss += seatCostMiss;

    rows.push({
      seat: data.seat || f,
      whiff_per_100: Number(data.whiff_per_100 || 0),
      whiff_cost_hit: seatCostHit,
      whiff_cost_miss: seatCostMiss,
    });
  }

  rows.sort((a, b) => b.whiff_per_100 - a.whiff_per_100 || a.seat.localeCompare(b.seat));

  return {
    schema: 'autopilot.wasted-turns.rank/1',
    top: rows.slice(0, topN),
    fleet: {
      seats_total: rows.length,
      turns_total: fleetTurns,
      whiff_turns: fleetWhiffTurns,
      whiff_per_100: fleetTurns > 0 ? Number(((fleetWhiffTurns / fleetTurns) * 100).toFixed(2)) : 0,
      whiff_cost_hit: fleetCostHit,
      whiff_cost_miss: fleetCostMiss,
    },
  };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const windowToMs = opts.nowMs;
  const windowFromMs = windowToMs - opts.windowDays * 24 * 3600 * 1000;

  let output;
  if (opts.mode === 'aggregate') {
    output = runAggregate(opts.aggregateDir, opts.top);
  } else if (opts.mode === 'usage-only') {
    if (!opts.transcript) {
      process.stderr.write('Error: --usage-only requires --transcript <path>\n');
      process.exit(2);
    }
    const proj = await projectUsageOnlyStream(opts.transcript, windowFromMs, windowToMs);
    output = {
      schema: 'autopilot.wasted-turns/1',
      seat: opts.seat,
      mode: 'usage-only',
      window: { from: toTaipeiIso(windowFromMs), to: toTaipeiIso(windowToMs) },
      turns_total: proj.turns_total,
      ctx_tokens: proj.ctx_tokens,
      whiff: {
        stop_block: null,
        hook_block: null,
        help_lookup: null,
        error_retry: null,
        repeat_chain: null,
      },
      whiff_turns: null,
      whiff_per_100: null,
      whiff_share: null,
    };
  } else {
    const account = os.userInfo().username;
    if (isOperatorAccount(account)) refuseSelf(opts, 'operator_account');
    if (isOperatorOnlySeat(opts.seat, seatDeclPath(opts))) refuseSelf(opts, 'operator_only_seat');
    const paths = opts.transcript ? [opts.transcript] : findSelfTranscripts(windowFromMs, opts);
    const res = await classifyTranscriptStream(paths, {
      hitFactor: opts.hitFactor,
      missFactor: opts.missFactor,
      windowFromMs,
      windowToMs,
    });
    output = {
      schema: 'autopilot.wasted-turns/1',
      seat: opts.seat,
      mode: 'self',
      window: { from: toTaipeiIso(windowFromMs), to: toTaipeiIso(windowToMs) },
      turns_total: res.turns_total,
      whiff: res.whiff,
      whiff_turns: res.whiff_turns,
      whiff_per_100: res.whiff_per_100,
      whiff_share: res.whiff_share,
    };
  }

  const json = JSON.stringify(output, null, 2) + '\n';
  if (opts.out) {
    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(opts.out, json, 'utf8');
  } else {
    process.stdout.write(json);
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  runAggregate,
  isOperatorAccount,
  isOperatorOnlySeat,
  findSelfTranscripts,
  selfTranscriptDir,
};
