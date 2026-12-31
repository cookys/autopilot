'use strict';

// operator-line.js — the one shared reading of the hand-in's 「給操作員看：」 line.
//
// Why: the showcase card's description is the first entry of SHOWCASE.json's `log`, and the
// sentence an operator should read off a ticket is the same sentence. Two paths hand a ticket in
// (lib/land-writeback.js handInClose for docs/tests-only merges, scripts/release-handin.js
// handinText for a satisfied release wait) and neither guaranteed the operator-facing line existed,
// sat where a reader looks first, or was free of the identifiers that make a sentence unreadable to
// an operator (ticket id, commit sha, file names). This module is the single rule both paths share.
//
// The line is a STANDALONE line of the hand-in text: everything after the colon on that line is the
// sentence. Both the full-width colon (給操作員看：) and the half-width one (給操作員看:) are read.
//
// Contract:
//   extractOperatorLine(text)  -> the sentence of the first matching line, or null
//   firstValidOperatorLine(text) -> the sentence of the first VALID matching line, or null
//   validateOperatorLine(s)    -> {ok:true} | {ok:false, reason}
//   applyOperatorLine(text)    -> the normalized text; NEVER throws, NEVER blocks a hand-in:
//     - no such line            -> text unchanged
//     - valid line(s)           -> the first valid line, normalized to `給操作員看：<sentence>`,
//                                  moved to line 1; every other operator line removed
//     - only invalid line(s)    -> all of them deleted, every other line kept as-is
//
// Node >= 20.10, built-ins only.

// The full-width form is what gets written back; the half-width form is only accepted on read.
const PREFIX = '給操作員看：';
// A standalone line whose trimmed text starts with either colon form.
const LINE_RE = /^[ \t]*給操作員看[：:](.*)$/;
// An operator-facing sentence carries no machine identifiers:
const TASK_ID_RE = /\b[0-9A-Z]{26}\b/; // 26-char fleet ticket id
const COMMIT_RE = /(?<![0-9a-fA-F])[0-9a-fA-F]{7,40}(?![0-9a-fA-F])/; // standalone 7..40 hex sha
// Token boundaries: a preceding/following character is a boundary unless it
// is a word/path character ([A-Za-z0-9_./-]). Chinese and punctuation count
// as boundaries, so `修改了Makefile。` and `更新了/etc設定` are caught too.
const BOUND_L = '(?<![A-Za-z0-9_./-])';
const BOUND_R = '(?![A-Za-z0-9_-])';
// Program / file name: a filename carrying a code or doc extension, in any
// path form (bare `app.ts`, `src/app.tsx`, `../lib/x.py`).
const FILE_RE = new RegExp(`${BOUND_L}[\\w./-]+\\.(?:js|mjs|cjs|ts|tsx|jsx|sh|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|lua|pl|r|vue|json|md|html|css|toml|yaml|yml)${BOUND_R}`);
// A path form with no extension (`src/app`, `scripts/`, `./lib`): a slash
// inside a word-like token is a path, not prose.
const PATH_RE = new RegExp(`${BOUND_L}[\\w.-]+\\/[\\w./-]*`);
// A leading-slash token is a filesystem path only in a real path shape: the
// first segment is a known Unix directory (etc/usr/var/...) or the path has
// two or more segments. A bare language/option segment (/English) is prose.
const ABS_PATH_RE = new RegExp(`${BOUND_L}\\/(?:(?:usr|etc|var|home|root|tmp|bin|sbin|lib|opt|srv|proc|sys|dev|mnt|media|run)(?:\\/[\\w.-]+)*|(?:[A-Za-z][\\w.-]*)\\/\\w[\\w.-]*)(?![\\w.-])`);
// Well-known extensionless program files: `Makefile`, `Dockerfile` (with or
// without a `.prod`-style suffix), `README`, `LICENSE`, `Jenkinsfile` ...
const KNOWN_FILE_RE = new RegExp(`${BOUND_L}(?:Makefile|Dockerfile|README|LICENSE|LICENCE|CHANGELOG|Jenkinsfile|Vagrantfile|Gemfile|Rakefile|Brewfile|Procfile|CMakeLists\\.txt)(?:\\.[\\w-]+)?${BOUND_R}`, 'i');
const DOTFILE_RE = new RegExp(`${BOUND_L}\\.(?:gitignore|dockerignore|env|npmrc|nvmrc)${BOUND_R}`, 'i');
// Backticks mark a code fragment: a `/`- or `.`-leading token inside them is a path even when the
// file-name regex above would need an extension to see it (a bare `scripts/` directory or `./`).
const BACKTICK_RE = /`([^`]*)`/g;

function extractOperatorLine(text) {
  if (typeof text !== 'string') return null;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const sentence = m[1].trim();
    return sentence || null;
  }
  return null;
}

function validateOperatorLine(sentence) {
  if (typeof sentence !== 'string') return { ok: false, reason: '空字串' };
  const text = sentence.trim();
  if (!text) return { ok: false, reason: '空字串' };
  if (TASK_ID_RE.test(text)) return { ok: false, reason: '含單號' };
  if (COMMIT_RE.test(text)) return { ok: false, reason: '含提交碼' };
  if (FILE_RE.test(text) || PATH_RE.test(text) || ABS_PATH_RE.test(text)
    || KNOWN_FILE_RE.test(text) || DOTFILE_RE.test(text)) return { ok: false, reason: '含程式名' };
  // A backticked fragment is a code token, whatever it starts with: a
  // non-Chinese single token inside backticks (a program, a file, a path)
  // is not prose. Chinese prose inside backticks still passes.
  for (const frag of text.match(BACKTICK_RE) || []) {
    const inner = frag.slice(1, -1).trim();
    if (inner && !/[㐀-鿿]/.test(inner) && !/\s/.test(inner)) return { ok: false, reason: '含程式名' };
  }
  return { ok: true };
}

// The sentence of the FIRST operator line that passes validation, or null.
// Every matching line is checked: an invalid first line must not hide a
// usable later one, and a caller showing one sentence must never show one
// that was validated only by position.
function firstValidOperatorLine(text) {
  if (typeof text !== 'string') return null;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const sentence = m[1].trim();
    if (!sentence) continue;
    if (validateOperatorLine(sentence).ok) return sentence;
  }
  return null;
}

function applyOperatorLine(text) {
  if (typeof text !== 'string') return text;
  // The line separator of the text itself, so a CRLF hand-in keeps its own endings on every line
  // this function does not rewrite.
  const sep = /\r\n|\r|\n/.exec(text);
  const eol = sep ? sep[0] : '\n';
  const lines = text.split(/\r\n|\r|\n/);
  // Validate EVERY matching line. The first valid sentence becomes the front
  // line; every other operator line (valid duplicate or invalid) is removed,
  // so deleting a bad first line can never promote an unchecked second one.
  // A line with nothing after the colon is not an operator line at all and
  // stays exactly as written.
  const rest = [];
  let kept = null;
  for (const line of lines) {
    const m = LINE_RE.exec(line);
    if (!m) { rest.push(line); continue; }
    const sentence = m[1].trim();
    if (!sentence) { rest.push(line); continue; }
    if (kept === null && validateOperatorLine(sentence).ok) kept = sentence;
    // every operator line is consumed here; only `kept` is written back
  }
  if (kept === null && !lines.some((line) => { const m = LINE_RE.exec(line); return m && m[1].trim(); })) {
    return text; // no usable operator line: the hand-in goes out exactly as written
  }
  const normalized = `${PREFIX}${kept}`;
  if (kept === null) return rest.join(eol); // all operator lines invalid: drop them all
  if (lines[0] === normalized && rest.length === lines.length - 1) return text;
  return [normalized].concat(rest).join(eol);
}

module.exports = { PREFIX, LINE_RE, extractOperatorLine, firstValidOperatorLine, validateOperatorLine, applyOperatorLine };