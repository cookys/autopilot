#!/usr/bin/env node
/**
 * pm-go.js — PM 給 go 的四步合一:補全碼 → 單上登記 → 直送執行席 → 記 go ledger。
 *
 * 子命令:
 *   give  --task <26碼> --repo <path> --sha <前綴> --branch <分支> --executors <addr,...> --scope-text <一句> [--ledger <檔>] [--dry-run]
 *   reply --task <26碼> --to <addr> --text <...> [--dry-run]
 *
 * 任一步失敗就停,印出失敗步驟與已完成步驟,exit 1。用法錯誤 exit 2。
 * 內文不可含 40 碼連續十六進位(守門會當憑證擋),只寫 12 碼前綴。
 * ledger 只在給了 --ledger 時 append,不 commit。
 */
'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const PREFIX_RE = /^[0-9a-f]{7,40}$/i;
const HEX40_RE = /[0-9a-f]{40}/i;

function defaultRunner(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
  if (r.error) return { status: 127, stdout: '', stderr: r.error.message };
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/** 當週 ISO 週檔名,例 2026-W50-go-ledger.md */
function isoWeekFile(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}-go-ledger.md`;
}

function isoMinute(date) {
  return date.toISOString().slice(0, 16) + 'Z';
}

class StepError extends Error {}

/** 內文過濾:含 40 碼連續十六進位就拒絕 */
function assertNo40Hex(label, text) {
  if (HEX40_RE.test(text)) throw new StepError(`${label} 含 40 碼十六進位,請改用 12 碼前綴`);
}

function fail(done, step, why, io) {
  io.err(`失敗步驟: ${step}: ${why}`);
  io.err(done.length ? `已完成: ${done.join(' | ')}` : '已完成: (無)');
  return 1;
}

function give(opts, ctx) {
  const { runner, io, now } = ctx;
  const done = [];
  const required = ['task', 'repo', 'sha', 'branch', 'executors', 'scopeText'];
  for (const k of required) if (!opts[k]) { io.err(`缺少參數 --${k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}`); return 2; }
  if (!ULID_RE.test(opts.task)) { io.err('--task 要 26 碼單號'); return 2; }
  if (!PREFIX_RE.test(opts.sha)) { io.err('--sha 要 7 至 40 碼十六進位前綴'); return 2; }
  const executors = opts.executors.split(',').map((s) => s.trim()).filter(Boolean);
  if (!executors.length) { io.err('--executors 至少一個位址'); return 2; }
  for (const to of executors) {
    if (to.startsWith('-')) { io.err(`--executors 位址不可以 - 開頭: ${to}`); return 2; }
  }
  const ctrlFields = ['task', 'repo', 'sha', 'branch', 'executors', 'scopeText'];
  if (opts.ledger != null) ctrlFields.push('ledger');
  for (const k of ctrlFields) {
    if (/[\u0000-\u001f\u007f]/.test(String(opts[k]))) {
      io.err(`--${k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())} 不可含控制字元`);
      return 2;
    }
  }
  try {
    assertNo40Hex('--scope-text', opts.scopeText);
    assertNo40Hex('--branch', opts.branch);
  } catch (e) { io.err(e.message); return 2; }
  if (/[\^~:?\\*[]|\.\.|@\{/.test(opts.branch)) { io.err('--branch 含不允許的修訂字元'); return 2; }
  const dry = !!opts.dryRun;
  const ledger = opts.ledger || null;

  // 步驟 1:補全碼並核對與 origin/<branch> 的祖先關係(唯讀,dry-run 也執行)
  const S1 = '1 補全碼與祖先核對';
  let full;
  {
    const r = runner('git', ['-C', opts.repo, 'rev-parse', '--verify', '--quiet', `${opts.sha}^{commit}`]);
    full = r.stdout.trim();
    if (r.status !== 0 || !/^[0-9a-f]{40}$/.test(full)) return fail(done, S1, `前綴 ${opts.sha} 找不到或不唯一`, io);
    const t = runner('git', ['-C', opts.repo, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${opts.branch}^{commit}`]);
    const tip = t.stdout.trim();
    if (t.status !== 0 || !tip) return fail(done, S1, `找不到 origin/${opts.branch}`, io);
    const a = runner('git', ['-C', opts.repo, 'merge-base', '--is-ancestor', full, tip]);
    if (a.status !== 0) return fail(done, S1, `${full.slice(0, 12)} 不是 origin/${opts.branch} 的祖先(非純快轉)`, io);
    done.push(`${S1} -> ${full.slice(0, 12)}`);
    io.out(`[1] ${full.slice(0, 12)} 與 origin/${opts.branch} 為祖先關係`);
  }

  // 步驟 2:單上登記 approval(scope 只放全碼)
  const S2 = '2 單上登記 go';
  const goArgs = ['task', 'go', opts.task, '--scope', full, '--executors', executors.join(',')];
  if (dry) io.out(`[2] dry-run: fleet ${goArgs.join(' ')}`);
  else {
    const r = runner('fleet', goArgs);
    if (r.status !== 0) return fail(done, S2, (r.stderr || r.stdout).trim().split('\n')[0] || `exit ${r.status}`, io);
    io.out(`[2] 已登記: ${r.stdout.trim().split('\n')[0] || 'ok'}`);
  }
  done.push(S2 + (dry ? '(dry-run)' : ''));

  // 步驟 3:直送每個執行席
  const S3 = '3 直送執行席';
  const body = `${opts.task}\ngo: ${opts.scopeText}\nsha: ${full.slice(0, 12)}(${opts.branch})\n依單上 approval 執行。`;
  try { assertNo40Hex('直送內文', body); } catch (e) { return fail(done, S3, e.message, io); }
  for (const to of executors) {
    if (dry) { io.out(`[3] dry-run: fleet send ${to} <<\n${body}`); continue; }
    const r = runner('fleet', ['send', to, body]);
    if (r.status !== 0) return fail(done, S3, `${to}: ${(r.stderr || r.stdout).trim().split('\n')[0] || 'exit ' + r.status}`, io);
    io.out(`[3] 已送 ${to}`);
  }
  done.push(S3 + (dry ? '(dry-run)' : ''));

  // 步驟 4:只有明確給 --ledger 才 append,不 commit
  if (ledger) {
    const S4 = '4 記 go ledger';
    const line = `- ${isoMinute(now())} go ${opts.scopeText}(${full.slice(0, 12)} -> ${opts.branch}),單 ${opts.task},執行席 ${executors.join(',')}\n`;
    if (dry) io.out(`[4] dry-run: append ${ledger}: ${line.trim()}`);
    else {
      try { fs.appendFileSync(ledger, line); } catch (e) { return fail(done, S4, e.message, io); }
      io.out(`[4] 已 append ${ledger}(未 commit)`);
    }
    done.push(S4 + (dry ? '(dry-run)' : ''));
  }
  return 0;
}

function reply(opts, ctx) {
  const { runner, io } = ctx;
  for (const k of ['task', 'to', 'text']) if (!opts[k]) { io.err(`缺少參數 --${k}`); return 2; }
  if (!ULID_RE.test(opts.task)) { io.err('--task 要 26 碼單號'); return 2; }
  if (/[\r\n]/.test(opts.to)) { io.err('--to 不可含換行'); return 2; }
  if (opts.to.startsWith('-')) { io.err('--to 不可以 - 開頭'); return 2; }
  if (HEX40_RE.test(opts.text)) { io.err('--text 含 40 碼十六進位,請改用 12 碼前綴'); return 2; }
  const body = `${opts.task}\n${opts.text}`;
  if (opts.dryRun) { io.out(`dry-run: fleet send ${opts.to} <<\n${body}`); return 0; }
  const r = runner('fleet', ['send', opts.to, body]);
  if (r.status !== 0) { io.err(`送出失敗: ${(r.stderr || r.stdout).trim().split('\n')[0] || 'exit ' + r.status}`); return 1; }
  io.out(`已送 ${opts.to}`);
  return 0;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') { opts.dryRun = true; continue; }
    if (!a.startsWith('--') || i + 1 >= argv.length) return null;
    opts[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
  }
  return opts;
}

function main(argv, ctx = {}) {
  const c = {
    runner: ctx.runner || defaultRunner,
    io: ctx.io || { out: (s) => console.log(s), err: (s) => console.error(s) },
    now: ctx.now || (() => new Date()),
  };
  const [sub, ...rest] = argv;
  const opts = parseArgs(rest);
  if (!opts || (sub !== 'give' && sub !== 'reply')) {
    c.io.err('用法: pm-go.js give|reply ...(見檔頭說明)');
    return 2;
  }
  return sub === 'give' ? give(opts, c) : reply(opts, c);
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { main, give, reply, isoWeekFile, defaultRunner };
