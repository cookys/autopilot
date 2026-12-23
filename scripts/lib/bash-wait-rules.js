'use strict';

// scripts/lib/bash-wait-rules.js — the shared EXECUTABLE-TEXT lexer for Bash guard hooks.
// hooks/depth0-delegate-gate.js and scripts/lib/bash-launch-rules.js load executableText
// from here, so the rules that scan a command never disagree about what is data.
//
// Rules run on EXECUTABLE text only: heredoc bodies and `#` comments are stripped first;
// quoted strings stay because `bash -c '…'` / `sh -c "…"` execute them.

// Strip the parts of a Bash command that are DATA, not executed commands: heredoc BODIES
// (`<<TAG … TAG`, quoted or unquoted tag, optional `-`) and `#` comments to end of line.
// Quote-aware: a `#` or `<<` inside single/double quotes is literal, and the executable text
// before AND after a heredoc introducer on its own line (`cat <<EOF; sleep 10`) is kept.
function executableText(cmd) {
  const out = [];
  const lines = String(cmd).split('\n');
  let heredocTag = null;
  for (const line of lines) {
    if (heredocTag !== null) {
      if (line.replace(/^\t+/, '') === heredocTag) heredocTag = null;
      continue; // heredoc body: data
    }
    let keep = '';
    let q = null; // active quote char
    // `#` opens a comment only at the START of a word (`echo foo\ #bar` keeps `#bar`).
    let wordStart = true;
    let i = 0;
    while (i < line.length) {
      const c = line[i];
      if (q) {
        if (c === '\\' && q === '"' && i + 1 < line.length) { keep += c + line[i + 1]; i += 2; continue; }
        if (c === q) q = null;
        keep += c; i += 1; continue;
      }
      if (c === '\\' && i + 1 < line.length) { keep += c + line[i + 1]; i += 2; wordStart = false; continue; }
      if (c === "'" || c === '"') { q = c; keep += c; i += 1; wordStart = false; continue; }
      if (c === '#' && wordStart) break; // comment to EOL
      if (c === '<' && line[i + 1] === '<' && line[i + 2] === '<') { keep += '<<<'; i += 3; wordStart = false; continue; } // here-string, not a heredoc
      if (c === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
        const m = /^<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][\w]*))/.exec(line.slice(i));
        if (m) { heredocTag = m[1] || m[2] || m[3]; i += m[0].length; wordStart = true; continue; } // drop the introducer only
      }
      wordStart = /[\s;&|(]/.test(c);
      keep += c; i += 1;
    }
    out.push(keep);
  }
  return `${out.join('\n')}\n`;
}

module.exports = {
  executableText,
};
