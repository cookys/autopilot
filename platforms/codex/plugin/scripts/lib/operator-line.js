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
//   extractOperatorLine(text)  -> the sentence, or null (no such line, empty sentence, non-string)
//   validateOperatorLine(s)    -> {ok:true} | {ok:false, reason}
//   applyOperatorLine(text)    -> the normalized text; NEVER throws, NEVER blocks a hand-in:
//     - no such line            -> text unchanged
//     - valid line              -> that line, normalized to `給操作員看：<sentence>`, moved to line 1,
//                                  every other line kept in its original order
//     - invalid line            -> that line deleted, every other line kept as-is
//
// Node >= 20.10, built-ins only.

// The full-width form is what gets written back; the half-width form is only accepted on read.
const PREFIX = '給操作員看：';
// A standalone line whose trimmed text starts with either colon form.
const LINE_RE = /^[ \t]*給操作員看[：:](.*)$/;
// An operator-facing sentence carries no machine identifiers:
const TASK_ID_RE = /\b[0-9A-Z]{26}\b/; // 26-char fleet ticket id
const COMMIT_RE = /(?<![0-9a-fA-F])[0-9a-fA-F]{7,40}(?![0-9a-fA-F])/; // standalone 7..40 hex sha
const FILE_RE = /[\w./-]+\.(?:js|mjs|cjs|sh|py|json|md|html|css|toml|yaml|yml)/; // program / file name
// Backticks mark a code fragment: a `/`- or `.`-leading token inside them is a path even when the
// file-name regex above would need an extension to see it (a bare `scripts/` directory or `./`).
const BACKTICK_RE = /`([^`]*)`/g;
const PATHISH_IN_BACKTICK_RE = /^[./]/;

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
  if (FILE_RE.test(text)) return { ok: false, reason: '含程式名' };
  // A code fragment in backticks that starts with `/` or `.` is a path, not prose.
  for (const frag of text.match(BACKTICK_RE) || []) {
    const inner = frag.slice(1, -1).trim();
    if (inner && PATHISH_IN_BACKTICK_RE.test(inner)) return { ok: false, reason: '含程式名' };
  }
  return { ok: true };
}

function applyOperatorLine(text) {
  if (typeof text !== 'string') return text;
  // The line separator of the text itself, so a CRLF hand-in keeps its own endings on every line
  // this function does not rewrite.
  const sep = /\r\n|\r|\n/.exec(text);
  const eol = sep ? sep[0] : '\n';
  const lines = text.split(/\r\n|\r|\n/);
  let index = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (LINE_RE.test(lines[i])) { index = i; break; }
  }
  if (index < 0) return text; // no such line: the hand-in goes out exactly as written
  const sentence = extractOperatorLine(lines[index]);
  if (sentence === null) return text; // nothing after the colon: not a line, nothing to move
  const verdict = validateOperatorLine(sentence);
  const rest = lines.slice(0, index).concat(lines.slice(index + 1)); // every line but that one, in order
  if (!verdict.ok) return rest.join(eol); // unreadable to an operator: drop just that line
  const normalized = `${PREFIX}${sentence}`;
  if (index === 0 && lines[0] === normalized) return text; // already first and already normalized
  return [normalized].concat(rest).join(eol);
}

module.exports = { PREFIX, extractOperatorLine, validateOperatorLine, applyOperatorLine };