'use strict';
// Pure literal shell-variable collection / substitution for the read guard.
// No file access, never throws. Values are capped so a hostile command cannot
// blow up the judgment; unknown pieces become the literal word UNKNOWN.
const MAX_VALUES = 8;
const MAX_SUBSTITUTIONS = 16;
const MAX_TEXT = 8192;
const MAX_WORK = 2000000;
const PREFIXES = new Set(['export', 'local', 'readonly', 'declare', 'typeset']);
const LEAD_KEYWORDS = new Set(['do', 'then', 'else', '{', '(']);

function tokenize(segment) {
  const out = [];
  let cur = ''; let quote = ''; let escaped = false;
  for (const c of String(segment || '')) {
    // An escaped $ or backtick is plain text to the shell; the escape is dropped here, so keep it from expanding.
    if (escaped) { cur += c === '$' || c === '`' ? 'UNKNOWN' : c; escaped = false; continue; }
    if (c === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) { cur += c; if (c === quote) quote = ''; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if (/\s/.test(c)) { if (cur) out.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

function stripPairedQuotes(value) {
  let v = String(value);
  if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) v = v.slice(1, -1);
  return v;
}

// Replace $(...) and backtick spans with UNKNOWN, leaving the rest literal.
function maskCommandSubstitutions(value) {
  let out = ''; let i = 0;
  while (i < value.length) {
    if (value[i] === '$' && value[i + 1] === '(') {
      let depth = 0; let j = i + 1;
      for (; j < value.length; j++) {
        if (value[j] === '(') depth++;
        else if (value[j] === ')') { depth--; if (depth === 0) { j++; break; } }
      }
      out += 'UNKNOWN'; i = j; continue;
    }
    if (value[i] === '`') {
      const end = value.indexOf('`', i + 1);
      out += 'UNKNOWN'; i = end < 0 ? value.length : end + 1; continue;
    }
    out += value[i]; i++;
  }
  return out;
}

// Work done since the last reset, in characters looked at. A spent budget stops all expansion: the caller then
// judges the text as written, exactly as it did before this module existed.
let work = 0;
function resetLiteralVarBudget() { work = 0; }
function spend(n) { work += n; if (work > MAX_WORK) throw new Error('literal-var budget spent'); }

function globTokens(pattern) {
  const out = [];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    const end = c === '[' ? pattern.indexOf(']', i + 2) : -1;
    if (end > i) { out.push(new RegExp(`^${pattern.slice(i, end + 1).replace(/^\[!/, '[^')}$`, 's')); i = end; } else out.push(c);
  }
  return out;
}

// Whole-string glob match. Backtracks to the last `*` only, so it is never exponential.
function globMatch(tokens, s) {
  let t = 0; let i = 0; let star = -1; let mark = 0;
  while (i < s.length) {
    spend(1);
    const tok = tokens[t];
    if (tok === '*') { star = t++; mark = i; continue; }
    if (tok !== undefined && (tok === '?' || (tok instanceof RegExp ? tok.test(s[i]) : tok === s[i]))) { t++; i++; continue; }
    if (star < 0) return false;
    t = star + 1; i = ++mark;
  }
  while (tokens[t] === '*') t++;
  return t === tokens.length;
}

function applyOperator(name, op, operand, value) {
  if (op === ':-') return value; // caller only calls when name has values
  if (op === ':off:len' || op === ':off') {
    const parts = operand.split(':').map(Number);
    const off = Number.isInteger(parts[0]) ? parts[0] : 0;
    if (parts.length < 2) return value.slice(off);
    const len = Number.isInteger(parts[1]) ? parts[1] : undefined;
    if (len === undefined) return value.slice(off);
    // A negative length is an end position counted from the tail; ending before the start is a bash error.
    if (len < 0) return value.length + len < off ? 'UNKNOWN' : value.slice(off, len);
    return value.slice(off, off + len);
  }
  // Quoting, escapes and nested expansions inside the operand are not modelled.
  if (/["'\\$`]/.test(operand)) return 'UNKNOWN';
  if (op === '##' || op === '#') {
    const pattern = globTokens(operand);
    // longest/shortest prefix that matches
    for (let k = op === '##' ? value.length : 0; op === '##' ? k >= 0 : k <= value.length; op === '##' ? k-- : k++) {
      if (globMatch(pattern, value.slice(0, k))) return value.slice(k);
    }
    return value;
  }
  if (op === '%%' || op === '%') {
    const pattern = globTokens(operand);
    for (let k = op === '%%' ? 0 : value.length; op === '%%' ? k <= value.length : k >= 0; op === '%%' ? k++ : k--) {
      if (globMatch(pattern, value.slice(k))) return value.slice(0, k);
    }
    return value;
  }
  if (op === '/' || op === '//') {
    // ${name/pat/repl}: first occurrence of a literal pat; `//` replaces every one.
    const cut = operand.indexOf('/');
    const pat = cut < 0 ? operand : operand.slice(0, cut);
    const repl = cut < 0 ? '' : operand.slice(cut + 1);
    if (!pat) return value;
    if (/[*?[]|^[#%]/.test(pat) || /[&~]/.test(repl)) return 'UNKNOWN';
    const parts = value.split(pat);
    spend(parts.length * (repl.length + 1));
    return op === '//' ? parts.join(repl) : parts.length < 2 ? value : parts[0] + repl + parts.slice(1).join(pat);
  }
  return value;
}

// Parse an expansion at text[i] === '$'. Returns {end, name, op, operand, raw} or null.
function parseExpansion(text, i) {
  if (text[i + 1] === '{') {
    const close = text.indexOf('}', i + 2);
    if (close < 0) return null;
    const inner = text.slice(i + 2, close);
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/.exec(inner);
    if (!m) return null;
    const rest = m[2];
    if (!rest) return { end: close + 1, name: m[1], op: null, operand: '', raw: text.slice(i, close + 1) };
    if (rest.startsWith(':-')) return { end: close + 1, name: m[1], op: ':-', operand: rest.slice(2), raw: text.slice(i, close + 1) };
    if (rest.startsWith('##')) return { end: close + 1, name: m[1], op: '##', operand: rest.slice(2), raw: text.slice(i, close + 1) };
    if (rest.startsWith('%%')) return { end: close + 1, name: m[1], op: '%%', operand: rest.slice(2), raw: text.slice(i, close + 1) };
    if (rest.startsWith('#')) return { end: close + 1, name: m[1], op: '#', operand: rest.slice(1), raw: text.slice(i, close + 1) };
    if (rest.startsWith('%')) return { end: close + 1, name: m[1], op: '%', operand: rest.slice(1), raw: text.slice(i, close + 1) };
    if (rest.startsWith('//')) return { end: close + 1, name: m[1], op: '//', operand: rest.slice(2), raw: text.slice(i, close + 1) };
    if (rest.startsWith('/')) return { end: close + 1, name: m[1], op: '/', operand: rest.slice(1), raw: text.slice(i, close + 1) };
    if (rest.startsWith(':')) {
      const parts = rest.slice(1).split(':');
      if (parts.length >= 1 && parts.every((p) => /^-?\d+$/.test(p))) {
        return { end: close + 1, name: m[1], op: parts.length >= 2 ? ':off:len' : ':off', operand: rest.slice(1), raw: text.slice(i, close + 1) };
      }
    }
    return null; // unsupported ${...} form: leave literal
  }
  const m = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(i));
  if (!m) return null;
  return { end: i + m[0].length, name: m[1], op: null, operand: '', raw: m[0] };
}

function substituteLiteralVars(text, vars) {
  try {
    if (typeof text !== 'string' || !vars || vars.size === 0 || text.length > MAX_TEXT) return [String(text ?? '')];
    let results = [String(text)];
    // Expand one expansion at a time, branching over values, freezing unknown ones.
    for (let guard = 0; guard < 64; guard++) {
      let changed = false;
      const next = [];
      for (const current of results) {
        spend(current.length);
        let i = 0; let rebuilt = ''; let expandedHere = false;
        while (i < current.length) {
          const exp = current[i] === '$' ? parseExpansion(current, i) : null;
          if (!exp || exp.name === 'HOME') { rebuilt += current[i]; i++; continue; }
          const values = vars.get(exp.name);
          if (!values || !values.length) { rebuilt += exp.raw; i = exp.end; continue; }
          // Known var: branch over its values.
          for (const v of values) {
            let substituted;
            if (exp.op === ':-') substituted = v;
            else if (exp.op) substituted = applyOperator(exp.name, exp.op, exp.operand, v);
            else substituted = v;
            const candidate = rebuilt + substituted + current.slice(exp.end);
            if (candidate.length <= MAX_TEXT && !next.includes(candidate)) next.push(candidate);
            if (next.length >= MAX_SUBSTITUTIONS) break;
          }
          expandedHere = true; changed = true; break; // restart scan on each branched candidate
        }
        if (!expandedHere) next.push(rebuilt);
        if (next.length >= MAX_SUBSTITUTIONS) break;
      }
      results = next.slice(0, MAX_SUBSTITUTIONS);
      if (!changed) break;
    }
    return results.length ? results : [String(text)];
  } catch { return [String(text ?? '')]; }
}

// Expand a collected value against already-known vars; unknown pieces -> UNKNOWN.
function expandValueForCollect(rawValue, vars) {
  // Nothing expands inside single quotes, so `$name` there is text, not a value this module knows.
  if (/^'[^']*[$`][^']*'$/.test(rawValue)) return 'UNKNOWN';
  let value = stripPairedQuotes(String(rawValue));
  value = maskCommandSubstitutions(value);
  // Substitute known $name/${name} (and computable forms); unknown refs -> UNKNOWN.
  let out = ''; let i = 0;
  while (i < value.length) {
    if (value[i] === '$') {
      const exp = parseExpansion(value, i);
      if (exp) {
        if (exp.name === 'HOME') { out += exp.raw; i = exp.end; continue; }
        const values = vars.get(exp.name);
        if (values && values.length) {
          // Branching handled by caller via substituteLiteralVars on the masked value;
          // here just expand the first value (caller re-expands via substitution pass).
          out += exp.raw; i = exp.end; continue;
        }
        out += 'UNKNOWN'; i = exp.end; continue;
      }
    }
    out += value[i]; i++;
  }
  return out;
}

function addValues(map, name, values) {
  const existing = map.get(name) || [];
  for (const v of values) {
    if (v === undefined || v === null) continue;
    if (!existing.includes(v)) existing.push(v);
  }
  map.set(name, existing.slice(0, MAX_VALUES));
}

// replace: each assignment overwrites earlier values (the caller knows it always runs) instead of adding to them.
function collectLiteralVars(segments, inherited, { replace = false } = {}) {
  try {
    const result = new Map();
    if (inherited instanceof Map) {
      for (const [k, v] of inherited) if (Array.isArray(v)) result.set(k, [...v].slice(0, MAX_VALUES));
    }
    const working = new Map();
    for (const [k, v] of result) working.set(k, [...v]);
    const record = (name, rawValue) => {
      if (rawValue.length > MAX_TEXT) { if (replace) working.delete(name); return; }
      let expanded;
      try {
        const masked = expandValueForCollect(rawValue, working);
        // Branch over known vars in the masked value.
        expanded = substituteLiteralVars(masked, working);
      } catch { expanded = [String(rawValue)]; }
      // A wholly-unknown value is not collected.
      const usable = expanded.filter((v) => !(v === 'UNKNOWN' || v === ''));
      if (replace) working.delete(name);
      if (usable.length) addValues(working, name, usable);
    };
    for (const segment of Array.isArray(segments) ? segments : []) {
      if (typeof segment !== 'string') continue;
      const toks = tokenize(segment);
      if (!toks.length) continue;
      // for name in w1 w2 ...
      let t = 0;
      while (t < toks.length && LEAD_KEYWORDS.has(toks[t])) t++;
      if (toks[t] === 'for' && toks[t + 1] && /^[A-Za-z_][A-Za-z0-9_]*$/.test(toks[t + 1]) && toks[t + 2] === 'in') {
        const name = toks[t + 1];
        for (let k = t + 3; k < toks.length; k++) record(name, toks[k].replace(/;+$/, ''));
        continue;
      }
      // Assignments: scan tokens that are at the head (after prefixes/lead keywords)
      // or immediately follow another assignment / prefix.
      let atHead = true;
      for (let k = 0; k < toks.length; k++) {
        const tok = toks[k];
        if (atHead && (PREFIXES.has(tok) || LEAD_KEYWORDS.has(tok))) { atHead = true; continue; }
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(tok);
        if (m && atHead) { record(m[1], m[2]); atHead = true; continue; }
        atHead = false;
      }
    }
    return working;
  } catch {
    return inherited instanceof Map ? new Map(inherited) : new Map();
  }
}

module.exports = { collectLiteralVars, substituteLiteralVars, resetLiteralVarBudget };
