'use strict';

const NEGATION_PHRASES = [
  '沒有下一步',
  '沒有後續',
  '無需後續',
  '無下一步',
  '無後續',
  'no next steps',
  'no next step',
  'no follow-up',
  'no follow up',
];

const MENTION_PATTERNS = [
  /建議/,
  /下一步/,
  /後續/,
  /follow-up/i,
  /follow up/i,
  /next step/i,
];

const FOLLOWUP_LINE = /^[ \t]*後續: task:([0-9A-HJKMNP-TV-Z]{26})[ \t]*$/;

const TERMINAL_STATES = new Set([
  'done',
  'accepted',
  'cancelled',
  'rejected',
  'failed',
  'declined',
]);

const EXPANSION = /\$\(|`|\$\{|\$[A-Za-z_][A-Za-z0-9_]*/;

function escapeRegExp(phrase) {
  return phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripNegations(text) {
  let out = String(text ?? '');
  for (const phrase of NEGATION_PHRASES) {
    out = out.replace(new RegExp(escapeRegExp(phrase), 'gi'), '');
  }
  return out;
}

function mentionsFollowup(text) {
  const stripped = stripNegations(text);
  return MENTION_PATTERNS.some((re) => re.test(stripped));
}

function followupLines(text) {
  const ids = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = FOLLOWUP_LINE.exec(line);
    if (match) ids.push(match[1]);
  }
  return ids;
}

// 已完成（done／accepted）的後續單等於後續已處理；其他終態（cancelled、failed…）不算。
const COMPLETED_STATES = new Set(['done', 'accepted']);

// Lazy parent chain of a task: has(id) walks parent_task_id upward through show() (fleet exposes no relates, so an
// ancestor is the one readable "this follow-up is connected" link). show(id) -> { ok, task }. Unreadable = not an ancestor.
function lazyAncestors(startId, show, maxDepth = 8) {
  const seen = new Set();
  let cur = startId;
  let walked = 0;
  const step = () => {
    const r = show(cur);
    const p = r && r.ok === true && r.task ? (r.task.parent_task_id || r.task.parent_id) : null;
    walked++;
    if (!p || seen.has(p)) { cur = null; return; }
    seen.add(p);
    cur = p;
  };
  return {
    has(id) {
      while (!seen.has(id) && cur && walked < maxDepth) step();
      return seen.has(id);
    },
  };
}

function hasLiveChild(children) {
  return (Array.isArray(children) ? children : []).some(
    (child) => child && !TERMINAL_STATES.has(child.state)
  );
}

// 子單已完成，且結案文字指名了它（至少前 10 碼）才算；沒指名的已完成子單不放行。
function hasNamedCompletedChild(children, text) {
  // 取出文字裡完整的單號詞（10～26 碼）；詞必須是子單號的前綴，不同的長詞（前 10 碼相同）不算指名。
  const tokens = String(text ?? '').match(/(?<![0-9A-Z])[0-9A-HJKMNP-TV-Z]{10,26}(?![0-9A-Z])/g) || [];
  return (Array.isArray(children) ? children : []).some(
    (child) =>
      child &&
      COMPLETED_STATES.has(child.state) &&
      typeof child.task_id === 'string' &&
      tokens.some((token) => child.task_id.startsWith(token))
  );
}

function successorReason(id, taskId, task, ancestors) {
  if (!task) return `後續任務 ${id} 不存在`;
  if (id === taskId) return `後續任務 ${id} 不可指向關閉中的任務本身`;
  const relates = Array.isArray(task.relates) ? task.relates : [];
  if (task.parent_task_id !== taskId && !relates.includes(taskId) && !(ancestors && ancestors.has(id))) {
    return `後續任務 ${id} 的父任務或 relates 未連到本任務`;
  }
  if (TERMINAL_STATES.has(task.state) && !COMPLETED_STATES.has(task.state)) {
    return `後續任務 ${id} 已是終態 ${task.state}`;
  }
  return null;
}

function checkDangling({ text, taskId, children, lookup, ancestors }) {
  if (!mentionsFollowup(text)) return { ok: true, reasons: [] };
  if (hasLiveChild(children) || hasNamedCompletedChild(children, text)) return { ok: true, reasons: [] };

  const reasons = [];
  let valid = false;
  for (const id of followupLines(text)) {
    const reason = successorReason(id, taskId, lookup(id), ancestors);
    if (reason) reasons.push(reason);
    else valid = true;
  }
  if (!valid) {
    reasons.push(
      '請新增一個未結束的子任務，或加上一行 `後續: task:<26碼>`；若確實沒有後續，請拿掉「建議」「下一步」'
    );
  }
  return { ok: valid, reasons: valid ? [] : reasons };
}

function readDelim(src, j) {
  let quoted = false;
  let delim = '';
  const c = src[j];
  if (c === "'" || c === '"') {
    quoted = true;
    const q = c;
    j += 1;
    while (j < src.length && src[j] !== q && src[j] !== '\n') {
      delim += src[j];
      j += 1;
    }
    if (src[j] === q) j += 1;
    return { quoted, delim, j };
  }
  while (j < src.length && src[j] !== '\n' && !/[\s|&;<>()]/.test(src[j])) {
    const ch = src[j];
    if (ch === '\\' || ch === "'" || ch === '"') {
      quoted = true;
      if (ch === '\\' && j + 1 < src.length && src[j + 1] !== '\n') {
        delim += src[j + 1];
        j += 2;
        continue;
      }
      j += 1;
      continue;
    }
    delim += ch;
    j += 1;
  }
  return { quoted, delim, j };
}

function unreadableHeredoc(command) {
  const src = String(command ?? '');
  let i = 0;
  while (i < src.length - 1) {
    if (!(src[i] === '<' && src[i + 1] === '<' && src[i + 2] !== '<')) {
      i += 1;
      continue;
    }
    let j = i + 2;
    let stripTabs = false;
    if (src[j] === '-') {
      stripTabs = true;
      j += 1;
    }
    while (src[j] === ' ' || src[j] === '\t') j += 1;
    const opened = readDelim(src, j);
    j = opened.j;
    if (!opened.delim) {
      i = Math.max(j, i + 2);
      continue;
    }
    const nl = src.indexOf('\n', j);
    if (nl === -1) return false;
    let k = nl + 1;
    const bodyLines = [];
    let closed = false;
    while (k <= src.length) {
      const next = src.indexOf('\n', k);
      const line = next === -1 ? src.slice(k) : src.slice(k, next);
      const cmp = stripTabs ? line.replace(/^\t*/, '') : line;
      if (cmp === opened.delim) {
        closed = true;
        k = next === -1 ? src.length : next + 1;
        break;
      }
      bodyLines.push(line);
      if (next === -1) break;
      k = next + 1;
    }
    if (closed && !opened.quoted && EXPANSION.test(bodyLines.join('\n'))) return true;
    i = closed ? k : Math.max(j, i + 2);
  }
  return false;
}

module.exports = {
  stripNegations,
  mentionsFollowup,
  followupLines,
  TERMINAL_STATES,
  checkDangling,
  lazyAncestors,
  unreadableHeredoc,
};
