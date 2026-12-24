#!/usr/bin/env node
'use strict';
// grok 邊界紀錄分批精簡原型。strace 照舊寫 <紀錄>；這支把新增的整行讀一遍，丟掉判讀程式
// （main-checkout-boundary.sh 的 NODE 段）一定用不到的行，接在 <紀錄>.part 後面，再把讀過的那段磁碟空間還掉。
// 用法：node compact.js <紀錄> [--final] [上限位元組]　（離開碼 3＝超過上限）
// --final：工人已經結束，連沒有換行的最後半行也處理（被殺時判讀程式看得到它，不能漏）。
// 每一批自成一段：批次結尾把還掛著的唯讀開檔全部寫出，半行照原樣留著，所以下一批不必記得上一批。
// 進度在 <紀錄>.pos：{raw 讀到哪, out 有效長度, full 是否超過上限}。先寫 .part 再換 .pos，最後才還空間；
// 中途被殺就從 .pos 重來（.part 先截回 out），不會漏也不會重複。
const fs = require('fs');
const { spawnSync } = require('child_process');

const CAP = 200 * 1024 * 1024;
const writeCall = /^(open|openat|openat2|creat|unlink|unlinkat|rename|renameat|renameat2|mkdir|mkdirat|rmdir|truncate|symlink|symlinkat|link|linkat)$/;
const spawnCall = /^(clone|clone3|fork|vfork)$/;
const openCall = /^(open|openat|openat2|creat)$/;
// /proc 底下只有這幾種名字會指回某個行程的目錄或 fd；其餘的判讀結果與當下狀態無關
const procAlias = /\/(cwd|root|exe|fd|\.\.)(\/|$)/;
const own = (s) => Buffer.from(s, 'latin1').latin1Slice(); // 切出來的字串會留住整塊緩衝，要長放就複製一份

class Reducer {
  constructor(write, open = []) {
    this.write = write;
    this.open = new Map(open); // 行程號 → 前半行：上一批已原樣寫出、還沒等到後半的
    this.unfinished = new Map(); // 行程號 → 前半行
    this.lazy = new Map(); // 行程號 → Map(fd → {rest, rel})：還沒寫出的唯讀開檔
    this.sawCall = false;
  }

  of(pid) {
    let m = this.lazy.get(pid);
    if (!m) { m = new Map(); this.lazy.set(pid, m); }
    return m;
  }

  emit(pid, rest) { this.write(`${pid} ${rest}\n`); }

  need(pid, fd) { // 這個 fd 指到哪裡要用到了：先補寫那筆唯讀開檔
    const m = this.lazy.get(pid);
    const e = m && m.get(fd);
    if (e) { this.emit(pid, e.rest); m.delete(fd); }
  }

  needAll(pid, onlyRelative) {
    const m = this.lazy.get(pid);
    if (!m) return;
    for (const [fd, e] of m) if (!onlyRelative || e.rel) { this.emit(pid, e.rest); m.delete(fd); }
  }

  flushAll() { for (const pid of this.lazy.keys()) this.needAll(pid); }

  needProc(pid, args) { // 路徑經過 /proc 的 cwd、root、fd：可能用到自己或別的行程的狀態
    if (!args.includes('/proc/') || !procAlias.test(args.replace(/"/g, '/'))) return;
    this.needAll(pid);
    for (const m of args.matchAll(/\/(\d+)(?=[/"])/g)) this.needAll(m[1]);
  }

  feed(raw) {
    const line = raw.trim();
    if (!line) return;
    const head = /^(\d+)\s+(.*)$/.exec(line);
    if (!head) { this.flushAll(); this.write(line + '\n'); return; } // 認不得的行照留
    const pid = head[1];
    const rest = head[2].trim();
    if (rest.endsWith('<unfinished ...>')) {
      if (this.open.has(pid)) { this.open.set(pid, own(rest.slice(0, -16))); this.write(line + '\n'); return; } // 蓋掉上一批留下的那半行，和判讀程式一樣
      this.unfinished.set(own(pid), own(rest.slice(0, -16)));
      return;
    }
    const res = rest.startsWith('<... ') && /^<\.\.\.\s+[a-z0-9_]+\s+resumed>(.*)$/.exec(rest);
    if (res) {
      const first = this.unfinished.get(pid);
      this.unfinished.delete(pid);
      if (first != null) this.call(pid, (first + res[1]).trim());
      else if (this.open.delete(pid)) this.emitCarried(pid, rest); // 前半已原樣寫出；兩邊都沒有的，判讀程式也不看
      return;
    }
    this.call(pid, rest);
  }

  // 跨批次的後半行：看不到前半用到誰的 fd，先把掛著的全部寫出，再照原樣留（每批只有幾行，不貴）。
  // 子行程號已知時，它在這一批先冒出來的暫存要丟掉：判讀程式在這一刻會用父行程的表整個蓋掉。
  emitCarried(pid, rest) {
    this.flushAll();
    this.emit(pid, rest);
    const c = /^<\.\.\.\s+(?:clone|clone3|fork|vfork)\s+resumed>.*\)\s*=\s*(\d+)/.exec(rest);
    if (c) this.lazy.delete(c[1]);
  }

  gone(pid) { // 行程結束：它的暫存沒人用得到了，除非有個還沒回來的呼叫正指著它
    if (!this.lazy.has(pid)) return;
    const dir = `/proc/${pid}/`;
    for (const half of [this.unfinished, this.open]) for (const first of half.values()) if (first.includes(dir)) { this.needAll(pid); break; }
    this.lazy.delete(pid);
  }

  call(pid, rest) {
    const m = /^([a-z0-9_]+)\((.*)\)\s*=\s*(-?\d+)/.exec(rest);
    if (!m) { // 沒有回傳值：判讀程式只在意換目錄與寫入類
      const nm = /^([a-z0-9_]+)\(/.exec(rest);
      if (nm && (nm[1] === 'chdir' || nm[1] === 'fchdir')) { this.needAll(pid, true); this.emit(pid, rest); }
      else if (nm && writeCall.test(nm[1])) this.emit(pid, rest);
      else if (rest.startsWith('+++')) this.gone(pid);
      return;
    }
    const [, name, args] = m;
    const ret = Number(m[3]);
    if (!this.sawCall) { this.sawCall = true; this.emit(pid, rest); return; } // 第一個出現的行程就是工人本身，順序不能變
    if (ret === -1) return;
    if (spawnCall.test(name)) {
      if (ret > 0) { this.emit(pid, `${name}() = ${ret}`); this.lazy.set(String(ret), new Map(this.lazy.get(pid))); }
      return;
    }
    if (name === 'chdir') { this.needProc(pid, args); this.needAll(pid, true); this.emit(pid, rest); return; }
    const fd0 = /^\s*(\d+)/.exec(args);
    if (name === 'fchdir') { if (fd0) this.need(pid, fd0[1]); this.needAll(pid, true); this.emit(pid, rest); return; }
    if (!writeCall.test(name)) { this.needAll(pid); this.emit(pid, rest); return; } // 沒在清單上的呼叫照留
    const isOpen = openCall.test(name);
    const writing = !isOpen || name === 'creat' || /O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND/.test(args);
    const first = /"((?:\\.|[^"\\])*)"(\.\.\.)?/.exec(args);
    const numericDir = name !== 'open' && name !== 'creat' && !/^\s*AT_FDCWD/.test(args);
    if (isOpen && !writing && first && !(first[1].startsWith('/proc/') && procAlias.test(first[1])) && (first[1].startsWith('/') || !numericDir)) {
      this.of(own(pid)).set(String(ret), { rest: own(rest), rel: !first[1].startsWith('/') });
      return;
    }
    for (const t of args.replace(/"(?:\\.|[^"\\])*"(?:\.\.\.)?/g, ' ').matchAll(/-?\d+/g)) this.need(pid, t[0]);
    this.needProc(pid, args);
    this.emit(pid, rest);
    if (isOpen) this.of(pid).delete(String(ret));
  }

  end(final) {
    if (!final) this.flushAll(); // 最後一批不用：後面沒有人會用到了
    for (const [pid, first] of this.unfinished) { this.emit(pid, `${first}<unfinished ...>`); this.open.set(pid, first); }
  }
}

function release(log, upto) { // 還掉讀過的磁碟空間；檔案大小與寫入位置不變，strace 照寫
  const whole = upto - (upto % 4096);
  if (whole > 0) spawnSync('fallocate', ['--punch-hole', '--offset', '0', '--length', String(whole), log], { stdio: 'ignore' });
}

// 短寫要接著寫完；寫不下去就丟例外，這一批的進度不存、也不還空間，原檔還在，下次從 .pos 重來。
function writeAll(fd, data, at) {
  for (let done = 0; done < data.length;) {
    const n = fs.writeSync(fd, data, done, data.length - done, at + done);
    if (!(n > 0)) throw new Error('part file write made no progress');
    done += n;
  }
  return at + data.length;
}

function save(posFile, pos) {
  fs.writeFileSync(`${posFile}.tmp`, JSON.stringify(pos), { mode: 0o600 });
  fs.renameSync(`${posFile}.tmp`, posFile);
}

function compact(log, cap = CAP, final = false, keep = false) {
  const posFile = `${log}.pos`;
  const outFile = `${log}.part`;
  let pos = { raw: 0, out: 0, full: false, open: [] };
  if (fs.existsSync(posFile)) pos = JSON.parse(fs.readFileSync(posFile, 'utf8'));
  if (pos.full) { release(log, fs.statSync(log).size); return pos; } // 已經放棄歸因：只還空間，不再讀
  const inFd = fs.openSync(log, 'r');
  const outFd = fs.openSync(outFile, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
  if (fs.fstatSync(outFd).size < pos.out) throw new Error('part file shorter than recorded');
  fs.ftruncateSync(outFd, pos.out);
  let out = pos.out;
  let held = [];
  let size = 0;
  const flush = () => {
    if (!pos.full && out + size > cap) pos.full = true; // 到上限：之後都不寫，判讀時一律當無法確認
    if (!pos.full && held.length) out = writeAll(outFd, Buffer.from(held.join(''), 'latin1'), out);
    held = []; size = 0;
  };
  const r = new Reducer((s) => { held.push(s); size += s.length; if (size > 1 << 20) flush(); }, pos.open);
  const buf = Buffer.alloc(1 << 20);
  let rest = '';
  let read = pos.raw;
  // 這一批只讀到開始時的檔尾：strace 還在寫，追著會動的檔尾可能永遠讀不完，進度和空間都交不出來。
  // raw 不會超過檔尾：它只在這裡存、值就是讀到的位置，而原檔只有在發布 full 之後才會被清空（full 上面就返回了）。
  const until = fs.fstatSync(inFd).size;
  for (let n; !pos.full && read < until && (n = fs.readSync(inFd, buf, 0, Math.min(buf.length, until - read), read)) > 0;) {
    read += n;
    const lines = (rest + buf.latin1Slice(0, n)).split('\n');
    rest = lines.pop();
    for (const l of lines) r.feed(l);
  }
  if (!pos.full) { // 超過上限就不必讀完，直接發布
    if (final && rest) { r.feed(rest); rest = ''; }
    r.end(final); flush();
  }
  pos.raw = read - rest.length; // 還沒換行的最後一段留給下一批
  pos.open = [...r.open];
  pos.out = out;
  fs.closeSync(outFd); fs.closeSync(inFd);
  save(posFile, pos);
  if (!keep) release(log, pos.full ? fs.statSync(log).size : pos.raw);
  return pos;
}

module.exports = { Reducer, compact, CAP };
if (require.main === module) {
  const args = process.argv.slice(2).filter((a) => a !== '--final');
  const pos = compact(args[0], Number(args[1]) || CAP, process.argv.includes('--final'));
  process.exitCode = pos.full ? 3 : 0;
}
