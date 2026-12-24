'use strict';

// land-fields.js — the `[land]` line a merged ticket carries instead of a typed
// release wait (Fleet-Task 01MAGJMWGWVZ4K6PTYV9JBMV39): the merge writes, at land
// time, the component, the hosts to verify on, what kind of follow-up the ticket
// needs, and the next step itself, so nothing waits on a version going live.
//
//   [land] merge=<12 hex> target=<branch> cleanup=<ok|partial:…> train=<…|none>
//          component=<slug> hosts=<ns/courier-name,…|registered|none>
//          kind=<readback|try|exam|close|ask> next=<single line to end of line>
//
// Pure functions, no I/O. `parseLandLine` also reads the pre-component shape
// (v:1) so old lines stay readable. `formatLandLine` validates and throws on any
// illegal field; `deriveNext` fills the defaults from the ticket's done_when and
// the change set. Node >= 20.10, built-ins only.

const KINDS = ['readback', 'try', 'exam', 'close', 'ask'];
const MERGE_RE = /^[0-9a-f]{12}$/;
const COMPONENT_RE = /^[a-z0-9][a-z0-9-]*$/;
const HOST_RE = /^[^\s/]+\/[^\s/]+$/;
const NEXT_MAX = 400;
const FALLBACK_NEXT = '原單沒有寫上線後的下一步，請原席判一次';

// Split one line into its key=value tokens, keeping the LAST key (`next`) as the
// rest of the line: next may carry spaces and `=` itself. Returns null when the
// line does not start with `[land] `.
function tokenize(line) {
  const text = String(line || '').trim();
  if (!text.startsWith('[land] ')) return null;
  const rest = text.slice('[land] '.length);
  const tokens = [];
  let cursor = 0;
  while (cursor < rest.length) {
    if (rest[cursor] === ' ') { cursor += 1; continue; }
    const eq = rest.indexOf('=', cursor);
    const space = rest.indexOf(' ', cursor);
    if (eq < 0 || (space >= 0 && space < eq)) return null;
    if (rest.startsWith('next=', cursor)) { tokens.push(rest.slice(cursor)); break; }
    if (space === -1) { tokens.push(rest.slice(cursor)); cursor = rest.length; break; }
    tokens.push(rest.slice(cursor, space));
    cursor = space + 1;
  }
  if (tokens.length === 0) return null;
  // `next` is always last when present; a v:1 line ends at train instead.
  return tokens;
}

function parseLandLine(text) {
  const tokens = tokenize(text);
  if (!tokens) return null;
  const fields = {};
  let nextValue = '';
  for (const token of tokens) {
    const eq = token.indexOf('=');
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (key === 'next') nextValue = value;
    else fields[key] = value;
  }
  if (!fields.merge || !fields.target || !fields.cleanup || !fields.train) return null;
  if (fields.component && !nextValue) return null; // v:2 without next is malformed
  const out = {
    v: fields.component ? 2 : 1,
    merge: fields.merge,
    target: fields.target,
    cleanup: fields.cleanup,
    train: fields.train,
  };
  if (fields.component) out.component = fields.component;
  if (fields.hosts) out.hosts = fields.hosts.split(',');
  if (fields.kind) out.kind = fields.kind;
  out.next = nextValue;
  return out;
}

function validateHosts(hosts) {
  if (!Array.isArray(hosts) || hosts.length === 0) {
    throw new Error('hosts must be a non-empty array (a courier address, "registered", or "none")');
  }
  for (const host of hosts) {
    if (typeof host !== 'string' || !host) throw new Error(`invalid hosts entry: ${JSON.stringify(host)}`);
    if (host === 'registered' || host === 'none') {
      if (hosts.length !== 1) throw new Error(`hosts entry "${host}" must be the only entry`);
      continue;
    }
    if (!HOST_RE.test(host)) {
      throw new Error(`invalid hosts entry "${host}": want ns/courier-name, "registered", or "none"`);
    }
  }
  return hosts;
}

// Normalize a caller-supplied next: newlines become single spaces, runs of
// whitespace collapse, trimmed. Empty or over the cap is an error.
function normalizeNext(next) {
  if (typeof next !== 'string') throw new Error('next must be a string');
  const normalized = next.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) throw new Error('next must not be empty');
  if (normalized.length > NEXT_MAX) throw new Error(`next exceeds ${NEXT_MAX} characters`);
  return normalized;
}

function formatLandLine(fields) {
  const f = fields || {};
  if (typeof f.merge !== 'string' || !MERGE_RE.test(f.merge)) {
    throw new Error(`merge must be 12 lowercase hex, got ${JSON.stringify(f.merge)}`);
  }
  if (typeof f.target !== 'string' || !f.target || /\s/.test(f.target)) {
    throw new Error(`target must be one token, got ${JSON.stringify(f.target)}`);
  }
  if (typeof f.cleanup !== 'string' || !f.cleanup || /\s/.test(f.cleanup)) {
    throw new Error(`cleanup must be one token, got ${JSON.stringify(f.cleanup)}`);
  }
  if (typeof f.train !== 'string' || !f.train || /\s/.test(f.train)) {
    throw new Error(`train must be one token, got ${JSON.stringify(f.train)}`);
  }
  if (typeof f.component !== 'string' || !COMPONENT_RE.test(f.component)) {
    throw new Error(`component must be lowercase with hyphens, got ${JSON.stringify(f.component)}`);
  }
  const hosts = validateHosts(f.hosts);
  if (!KINDS.includes(f.kind)) throw new Error(`kind must be one of ${KINDS.join('|')}, got ${JSON.stringify(f.kind)}`);
  if (f.kind === 'close' && !(hosts.length === 1 && hosts[0] === 'none')) {
    throw new Error('kind=close requires hosts=none');
  }
  const next = normalizeNext(f.next);
  return `[land] merge=${f.merge} target=${f.target} cleanup=${f.cleanup} train=${f.train} `
    + `component=${f.component} hosts=${hosts.join(',')} kind=${f.kind} next=${next}`;
}

// The done_when command shape: `cmd <command> =~ <needle>`. The command may
// itself carry spaces; the first ` =~ ` splits command from needle.
const DONE_WHEN_CMD_RE = /^cmd\s+(.+?)\s+=~\s*(.+?)\s*$/;

function firstDoneWhenCmd(doneWhen) {
  const items = Array.isArray(doneWhen) ? doneWhen : [];
  for (const item of items) {
    const text = typeof item === 'string' ? item : (item && typeof item.text === 'string' ? item.text : '');
    const match = DONE_WHEN_CMD_RE.exec(text.trim());
    if (match) return { command: match[1].trim(), needle: match[2].trim() };
  }
  return null;
}

// A readback instruction is safe only when the receiver can run it verbatim:
// a `git …` command whose tokens stay inside the repo — no absolute path, no
// `~`, no `..` path segment. `a..b` ranges carry no slash and stay safe.
// Quotes are stripped before judging, and the value stuck onto `=` or `-C`
// is judged too: `git --git-dir=/abs` and `git -C/abs` hide an absolute path
// in the same token as the flag.
function stripQuotes(token) {
  return token.replace(/^['"]+|['"]+$/g, '');
}

function isUnsafePathValue(value) {
  const v = stripQuotes(value);
  if (!v) return true;
  if (v.startsWith('/') || v.startsWith('~') || v.includes('~')) return true;
  return v.split('/').some((segment) => segment === '..');
}

function isSafeReadbackCommand(command) {
  if (typeof command !== 'string' || !command.startsWith('git ')) return false;
  for (const raw of command.split(/\s+/)) {
    if (!raw) continue;
    const token = stripQuotes(raw);
    if (token === 'git') continue;
    if (token.startsWith('-C') && token.length > 2) {
      if (isUnsafePathValue(token.slice(2))) return false;
      continue;
    }
    const eq = token.indexOf('=');
    if (eq >= 0) {
      if (isUnsafePathValue(token.slice(eq + 1))) return false;
      continue;
    }
    if (isUnsafePathValue(token)) return false;
  }
  return true;
}

// The command half of a `<command> => <needle>` next: the part before the
// first ` => `, or the whole trimmed next when it carries no separator.
function readbackCommand(next) {
  const text = String(next || '').trim();
  const idx = text.indexOf(' => ');
  return idx < 0 ? text : text.slice(0, idx).trim();
}

// Normalize a component name to the `[land]` slug shape: lowercase, runs of
// non-alphanumerics become one hyphen, leading/trailing hyphens trimmed;
// an empty result falls back to 'unknown' so the line is always writable.
function normalizeComponent(value) {
  const slug = String(value ?? '').trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'unknown';
}

// The normalized form normalizeNext / normalizeNextTruncate share: newlines
// become single spaces, runs of whitespace collapse, trimmed.
function normalizedNextText(next) {
  return String(next).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    .replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
}

// Like normalizeNext but never throws on length: over-cap text is cut to the
// cap so a too-long done_when-derived next still writes as kind=ask.
function normalizeNextTruncate(next) {
  const normalized = normalizedNextText(next);
  return normalized.length > NEXT_MAX ? normalized.slice(0, NEXT_MAX).replace(/\s+$/, '') : normalized;
}

function isTestOrDocsFile(filePath) {
  const p = String(filePath || '');
  if (!p) return false;
  if (/\.test\./.test(p)) return true;
  if (/(^|\/)tests\//.test(p)) return true;
  if (p.endsWith('.md')) return true;
  if (/(^|\/)docs\//.test(p)) return true;
  return false;
}

// Decide the land line's kind / next / hosts defaults. Explicit caller values
// win, but only in pairs: exactly one of kind / next is a usage error (checked
// by the caller before any merge write; this returns { error } so the caller
// can stop with the same shape). Never derives kind=close from a test/docs-only
// change: a ticket may still have other work outstanding.
function deriveNext(input) {
  const { kind, next, hosts, doneWhen, changedFiles } = input || {};
  const hasKind = kind !== undefined && kind !== null && String(kind).trim() !== '';
  const hasNext = next !== undefined && next !== null && String(next).trim() !== '';
  if (hasKind !== hasNext) {
    return { error: `give both --kind and --next, or neither (got kind=${hasKind ? 'set' : 'unset'}, next=${hasNext ? 'set' : 'unset'})` };
  }
  let resolvedKind;
  let resolvedNext;
  if (hasKind) {
    resolvedKind = String(kind).trim();
    // An explicit kind=readback must carry a runnable, repo-local `git …`
    // command in its next; anything else is a usage error (checked by the
    // caller before any git action, this returns { error } for that shape).
    if (resolvedKind === 'readback') {
      if (!isSafeReadbackCommand(readbackCommand(next))) {
        return { error: 'kind=readback next must start with a repo-local git command (git …, no absolute path, ~, or ..)' };
      }
    }
    try {
      resolvedNext = normalizeNext(next);
    } catch (error) {
      return { error: error.message };
    }
  } else {
    const cmd = firstDoneWhenCmd(doneWhen);
    if (cmd) {
      // A done_when command the receiver may not run (not `git `, absolute
      // path, `~`, or `..`) is not a readback: the line becomes kind=ask and
      // the command rides in next as evidence instead.
      if (!isSafeReadbackCommand(cmd.command)) {
        resolvedKind = 'ask';
        resolvedNext = normalizeNextTruncate(`done_when：${cmd.command} => ${cmd.needle}`);
      } else {
        const candidate = `${cmd.command} => ${cmd.needle}`;
        // Truncation is a lossy cut, so a safe command whose next had to be
        // shortened is no longer a verbatim readback: downgrade to ask.
        resolvedKind = normalizedNextText(candidate).length > NEXT_MAX ? 'ask' : 'readback';
        resolvedNext = normalizeNextTruncate(candidate);
      }
    } else {
      resolvedKind = 'ask';
      resolvedNext = FALLBACK_NEXT;
    }
  }
  let resolvedHosts;
  if (hosts !== undefined && hosts !== null && hosts !== '') {
    resolvedHosts = Array.isArray(hosts) ? hosts : String(hosts).split(',');
    try {
      validateHosts(resolvedHosts);
    } catch (error) {
      return { error: error.message };
    }
  } else {
    const files = Array.isArray(changedFiles) ? changedFiles : [];
    resolvedHosts = files.length > 0 && files.every(isTestOrDocsFile) ? ['none'] : ['registered'];
  }
  if (resolvedKind === 'close' && !(resolvedHosts.length === 1 && resolvedHosts[0] === 'none')) {
    return { error: 'kind=close requires hosts=none' };
  }
  if (!KINDS.includes(resolvedKind)) {
    return { error: `kind must be one of ${KINDS.join('|')}, got ${JSON.stringify(resolvedKind)}` };
  }
  return { kind: resolvedKind, next: resolvedNext, hosts: resolvedHosts };
}

module.exports = {
  KINDS,
  NEXT_MAX,
  FALLBACK_NEXT,
  parseLandLine,
  formatLandLine,
  deriveNext,
  validateHosts,
  isTestOrDocsFile,
  firstDoneWhenCmd,
  isSafeReadbackCommand,
  normalizeComponent,
  normalizeNextTruncate,
};
