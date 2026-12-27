#!/usr/bin/env node
'use strict';
// One newline-delimited JSON request/response over a Unix socket. Persist only the
// broker's allowed content fields; ok/rc/redactions are never logged or stored.
const { spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const EDIT_ONLY = `=== HARNESS DIRECTIVE (overrides any conflicting instruction in the task) ===
Make ONLY the file edits the task requires, in the current working directory. Do NOT
git commit, git push, or open a PR — the harness commits your edits and a separate review
verifies them. Ignore any instruction in the task below to commit, push, or open a PR.
===

`;
const MAX_PROMPT_BYTES = 64 * 1024;
// Both runners share this protocol; only deployment policy differs.
function brokerConfig(runner = 'cursor', env = process.env, readFile = fs.readFileSync) {
  if (runner !== 'cursor' && runner !== 'kimi') throw new Error('unknown broker runner');
  const configFile = env.AUTOPILOT_BROKER_PATHS_FILE || path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config'), 'autopilot', 'broker-paths.json');
  let paths = {};
  try {
    const data = JSON.parse(readFile(configFile, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('expected an object');
    for (const name of ['cursor', 'kimi']) {
      if (data[name] === undefined) continue;
      if (!data[name] || typeof data[name] !== 'object' || Array.isArray(data[name])) throw new Error(`invalid ${name} configuration`);
      for (const key of ['socket', 'workRoot']) {
        if (data[name][key] !== undefined && (typeof data[name][key] !== 'string' || !path.isAbsolute(data[name][key]))) throw new Error(`invalid ${name}.${key}: expected absolute path`);
      }
    }
    paths = data[runner] || {};
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`broker paths file ${configFile}: ${err.message}`);
  }
  if (runner === 'cursor') return {
    runner, socket: env.AUTOPILOT_CURSOR_BROKER_SOCK || paths.socket || '/srv/cursor-broker/sock',
    workRoot: env.AUTOPILOT_CURSOR_WORK_ROOT || paths.workRoot || '/srv/cursor-work',
    modelPattern: /^(?:composer-[0-9][0-9.]*|grok-4\.7-(?:low|medium|high))$/, defaultModel: 'composer-2.5',
    modelError: 'cursor broker requires a composer model or one of grok-4.7-low/grok-4.7-medium/grok-4.7-high', quotaObserver: './cursor-quota-observe',
  };
  if (runner === 'kimi') return {
    runner, socket: env.AUTOPILOT_KIMI_BROKER_SOCK || paths.socket || '/srv/kimi-broker-team/sock',
    workRoot: env.AUTOPILOT_KIMI_BROKER_WORK_ROOT || paths.workRoot || '/srv/kimi-work',
    modelPattern: new RegExp(env.AUTOPILOT_KIMI_BROKER_MODEL_PATTERN || '^kimi-code/[A-Za-z0-9._-]+$'),
    defaultModel: 'kimi-code/kimi-for-coding', modelError: 'kimi broker requires a matching model',
    quotaObserver: './kimi-quota-observe',
  };
  throw new Error('unknown broker runner');
}
// Pure precedence rule; socketGroup is supplied by the caller's stat probe. When neither
// source names a group, refuse: the old fixed fallback silently ran `sg` for a group the
// account may not have (build hosts without it died deep in the run instead of up front).
function resolveBrokerGroup(runner, env = process.env, socketGroup = '') {
  const key = runner === 'kimi' ? 'AUTOPILOT_KIMI_BROKER_GROUP' : 'AUTOPILOT_CURSOR_BROKER_GROUP';
  const group = env[key] || socketGroup;
  if (!group) {
    const socket = brokerConfig(runner, env).socket;
    throw new Error(`${runner} broker group unknown (socket: ${socket}): set ${key} or make the socket's own group readable (stat)`);
  }
  return group;
}
function brokerGroup(runner, env = process.env) {
  const result = spawnSync('stat', ['-c', '%G', '--', brokerConfig(runner, env).socket], { encoding: 'utf8' });
  return resolveBrokerGroup(runner, env, result.status === 0 ? result.stdout.trim() : '');
}
function validateModel(model, runner = 'cursor') {
  const config = brokerConfig(runner);
  if (!config.modelPattern.test(model)) throw new Error(config.modelError);
}
function readPrompt(file, runner = 'cursor') {
  const prompt = EDIT_ONLY + fs.readFileSync(file, 'utf8');
  if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw new Error(`${runner} broker prompt exceeds 64 KiB (including harness directive)`);
  return prompt;
}
function request({ socket, worktree, prompt, model, timeout_s, runner = 'cursor' }) {
  if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw new Error(`${runner} broker prompt exceeds 64 KiB`);
  validateModel(model, runner);
  if (!Number.isInteger(timeout_s) || timeout_s < 60 || timeout_s > 3600) throw new Error(`${runner} broker timeout_s must be an integer 60-3600`);
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socket);
    const chunks = [];
    let bytes = 0;
    // Broker queue time is not job execution time. The caller's watchdog owns
    // the wall limit; do not time out a serialized job merely for waiting.
    conn.on('connect', () => conn.write(JSON.stringify({ worktree, prompt, model, timeout_s }) + '\n'));
    conn.on('error', () => reject(new Error(`${runner} broker socket error`)));
    conn.on('end', () => reject(new Error(`${runner} broker closed before a response line`)));
    conn.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 16 * 1024 * 1024) { conn.destroy(); reject(new Error(`${runner} broker response too large`)); return; }
      chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      const end = buffer.indexOf(10);
      if (end < 0) return;
      conn.destroy();
      try {
        const raw = JSON.parse(buffer.subarray(0, end).toString('utf8'));
        resolve(projectReply(raw, runner));
      } catch (err) {
        reject(err instanceof Error && /broker invalid response$/.test(err.message) ? err : new Error(`${runner} broker invalid response`));
      }
    });
  });
}
// rejected/stopped_billing/timeout/agent_failed never apply the diff.
// A missing verdict, or explicit "failed" with ok:true, still applies it so
// dispatch can commit and then classify the raw verdict.
const HARD_FAIL = new Set(['rejected', 'stopped_billing', 'timeout', 'agent_failed']);
function projectReply(raw, runner) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.ok !== 'boolean'
    || ['diff', 'log', 'run_id'].some(key => typeof raw[key] !== 'string')
    || !(raw.reason == null || typeof raw.reason === 'string')) {
    throw new Error(`${runner} broker invalid response`);
  }
  const verdict = Object.prototype.hasOwnProperty.call(raw, 'verdict') ? raw.verdict : null;
  const billing_confirmed = raw.billing_confirmed === true;
  const billing_line = typeof raw.billing_line === 'string' ? raw.billing_line.slice(0, 160) : '';
  const response = {
    diff: raw.diff, log: raw.log, run_id: raw.run_id, verdict,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    billing_confirmed, billing_line,
  };
  // Broker-reported token usage passes through when it is an object; absent or
  // malformed usage stays absent (unknown is null, never guessed). The author
  // rail copies this into the result JSON, which the usage ledger reads.
  if (raw.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage)) response.usage = raw.usage;
  const hardFail = typeof verdict === 'string' && HARD_FAIL.has(verdict);
  const missing = verdict == null || verdict === '';
  const success = raw.ok === true && !hardFail && (verdict === 'done' || missing || verdict === 'failed');
  return { response, success };
}
function socketDenied(runner, env = process.env) {
  let socket;
  try { socket = brokerConfig(runner, env).socket; } catch { return false; }
  const denied = (err) => !!(err && (err.code === 'EACCES' || err.code === 'EPERM'));
  try { fs.statSync(path.dirname(socket)); } catch (err) { return denied(err); }
  try {
    if (!fs.statSync(socket).isSocket()) return false;
  } catch (err) { return denied(err); }
  try { fs.accessSync(socket, fs.constants.W_OK); } catch (err) { return denied(err); }
  return false;
}
function brokerAvailableDirect(runner = 'kimi', { env = process.env, now } = {}) {
  try {
    const config = brokerConfig(runner, env);
    if (!fs.statSync(config.socket).isSocket()) return false;
    const quota = require(config.quotaObserver);
    return runner === 'kimi' ? !quota.exhaustedKimi({ env, now }) : quota.cursorState({ env, now }) !== 'exhausted';
  } catch { return false; }
}

// route5c point 4: WHY is kimi unavailable? `kimi_broker_not_configured` — nothing was
// ever set up on this host: no paths file names a kimi entry, no env override names a
// socket, and the deployment-default socket does not exist either (message:
// 「Kimi 路徑沒設定」). Everything else — a paths file with a kimi entry, an env
// override, a broken paths file, a default socket that cannot be reached — is
// `kimi_broker_unreachable`. This names the reason only: the available/unavailable
// verdict stays with brokerAvailable and is unchanged.
function kimiBrokerUnavailableReason(env = process.env, { socketExists = defaultSocketExists } = {}) {
  const UNREACHABLE = { reason: 'kimi_broker_unreachable', message: 'kimi broker socket unreachable' };
  const NOT_CONFIGURED = { reason: 'kimi_broker_not_configured', message: 'Kimi 路徑沒設定' };
  if (env.AUTOPILOT_KIMI_BROKER_SOCK) return UNREACHABLE;
  const configFile = env.AUTOPILOT_BROKER_PATHS_FILE
    || path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config'), 'autopilot', 'broker-paths.json');
  let namedKimi = false;
  try {
    const data = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    namedKimi = !!(data && typeof data === 'object' && !Array.isArray(data) && data.kimi && typeof data.kimi === 'object');
  } catch (err) {
    // A file that exists but cannot be read/parsed was set up by someone; only a
    // missing file leaves the question to the default socket.
    if (err && err.code !== 'ENOENT') return UNREACHABLE;
  }
  if (namedKimi) return UNREACHABLE;
  let socket;
  try {
    socket = brokerConfig('kimi', env).socket;
  } catch {
    return UNREACHABLE; // a config error is a setup problem, not an absent setup
  }
  let present;
  try {
    present = !!socketExists(socket);
  } catch {
    present = false;
  }
  return present ? UNREACHABLE : NOT_CONFIGURED;
}

function defaultSocketExists(socket) {
  try {
    return fs.statSync(socket).isSocket();
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    return true; // exists but unstattable: reachable enough to be "configured"
  }
}
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
// sg prompts for a password when the user is not a configured member. Never call it then.
function groupMember(group) {
  let username;
  try { username = os.userInfo().username; } catch { return false; }
  const listed = spawnSync('id', ['-Gn', username], {
    encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (listed.status !== 0 || typeof listed.stdout !== 'string') return false;
  return listed.stdout.trim().split(/\s+/).includes(group);
}
function groupWrapperBin(runner, env, group) {
  const key = runner === 'kimi' ? 'AUTOPILOT_KIMI_GROUP_WRAPPER' : runner === 'cursor' ? 'AUTOPILOT_CURSOR_GROUP_WRAPPER' : '';
  const override = key ? env[key] : '';
  if (override) return override;
  return groupMember(group) ? 'sg' : '';
}
// One shot through the group wrapper. `available-direct` does not call this, so a still-denied inner run stays denied.
function probeAvailable(runner, env, now) {
  const group = brokerGroup(runner, env);
  const wrapper = groupWrapperBin(runner, env, group);
  if (!wrapper) return 4;
  const args = [process.execPath, __filename, 'available-direct', runner];
  if (now !== undefined) args.push(String(now));
  const command = args.map(shQuote).join(' ');
  const probed = spawnSync(wrapper, [group, '-c', command], {
    env, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return probed.status === 0 || probed.status === 3 ? probed.status : 4;
}
function brokerAvailable(runner = 'kimi', { env = process.env, now } = {}) {
  if (socketDenied(runner, env)) {
    // A group that cannot be resolved (no env, unreadable socket group) makes the wrapper
    // probe impossible: report unavailable to boolean callers instead of throwing. The CLI
    // `available` path surfaces the rich refusal itself.
    try { return probeAvailable(runner, env, now) === 0; } catch { return false; }
  }
  return brokerAvailableDirect(runner, { env, now });
}
function observeQuota(runner, verdict, fields = {}) {
  return require(brokerConfig(runner).quotaObserver).observe({
    verdict,
    billing_confirmed: fields.billing_confirmed === true,
    billing_line: typeof fields.billing_line === 'string' ? fields.billing_line.slice(0, 160) : '',
  });
}
async function main(argv) {
  if (argv[0] === 'available' || argv[0] === 'available-direct') {
    const direct = argv[0] === 'available-direct';
    if (direct ? argv.length !== 2 && argv.length !== 3 : argv.length !== 2) throw new Error('broker available requires runner');
    const deniedMsg = `${argv[1]} broker socket not accessible: run under the socket's group\n`;
    if (socketDenied(argv[1])) {
      if (direct) {
        process.stderr.write(deniedMsg);
        return 4;
      }
      const probed = probeAvailable(argv[1], process.env);
      if (probed === 0 || probed === 3) return probed;
      process.stderr.write(deniedMsg);
      return 4;
    }
    return brokerAvailableDirect(argv[1], direct && argv[2] !== undefined ? { now: argv[2] } : {}) ? 0 : 3;
  }
  if (argv[0] === 'observe') {
    if (argv.length !== 3 && argv.length !== 5) throw new Error('broker observe requires runner and verdict');
    observeQuota(argv[1], argv[2], { billing_confirmed: argv[3] === 'true', billing_line: argv[4] || '' });
    return 0;
  }
  const args = {};
  const keys = new Set(['socket', 'worktree', 'prompt-file', 'model', 'timeout-s', 'out', 'runner']);
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || !keys.has(key) || !argv[i + 1] || key in args) throw new Error('invalid cursor broker client arguments');
    args[key] = argv[i + 1];
  }
  for (const key of keys) if (!args[key] && !['socket', 'runner'].includes(key)) throw new Error(`missing --${key}`);
  const runner = args.runner || 'cursor';
  const { response, success } = await request({
    runner, socket: (runner === 'cursor' && process.env.AUTOPILOT_CURSOR_BROKER_SOCK) || args.socket || brokerConfig(runner).socket,
    worktree: args.worktree, prompt: readPrompt(args['prompt-file'], runner), model: args.model, timeout_s: Number(args['timeout-s']),
  });
  fs.writeFileSync(args.out, JSON.stringify(response) + '\n', { mode: 0o600 });
  return success ? 0 : 1;
}
module.exports = { EDIT_ONLY, MAX_PROMPT_BYTES, brokerConfig, resolveBrokerGroup, brokerGroup, validateModel, brokerAvailable, brokerAvailableDirect, kimiBrokerUnavailableReason, observeQuota, readPrompt, request, projectReply, socketDenied, main };
if (require.main === module) main(process.argv.slice(2)).then(rc => { process.exitCode = rc; }).catch(err => {
  process.stderr.write(`${err.message}\n`); process.exitCode = 2;
});
