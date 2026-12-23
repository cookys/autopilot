'use strict';

/**
 * Tests for scripts/lib/bash-wait-rules.js — the shared EXECUTABLE-TEXT lexer
 * (heredoc bodies / `#` comments stripped, quotes kept).
 * Run: node --test scripts/bash-wait-rules.test.js
 *
 * Pure string module: no fs, no env, no subprocesses.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { executableText } = require('./lib/bash-wait-rules.js');

// ── executableText: strip heredoc bodies and `#` comments, keep quotes ──────

test('executableText: `#` comments are stripped only at a word start', () => {
  assert.equal(executableText('echo hi # a comment'), 'echo hi \n');
  assert.equal(executableText('# only a comment'), '\n');
  assert.equal(executableText('echo foo#bar'), 'echo foo#bar\n'); // mid-word # is literal
  // After an escaped space the lexer's wordStart latch stays false, so `#bar` is
  // kept (an approximation — real bash would treat it as a comment).
  assert.equal(executableText('echo foo\\ #bar'), 'echo foo\\ #bar\n');
});

test('executableText: `#` inside single/double quotes is literal', () => {
  assert.equal(executableText('echo "# not a comment"'), 'echo "# not a comment"\n');
  assert.equal(executableText("echo '# also not'"), "echo '# also not'\n");
});

test('executableText: heredoc bodies are data; the introducer line keeps its executable parts', () => {
  const script = 'cat <<EOF\nsleep 100\nEOF\necho done\n';
  // The empty line left by the final newline is kept, hence the trailing blank.
  assert.equal(executableText(script), 'cat \necho done\n\n');
  // Executable text AFTER a mid-line introducer is kept.
  assert.equal(executableText('cat <<EOF; sleep 10\nbody\nEOF\n'), 'cat ; sleep 10\n\n');
});

test('executableText: quoted tags and <<- with a tab-indented terminator', () => {
  assert.equal(executableText("cat <<'END'\nbody\nEND\n"), 'cat \n\n');
  assert.equal(executableText('cat <<-EOF\n\tbody\n\tEOF\n'), 'cat \n\n');
});

// Real bug, module left unchanged per task rule: bash-wait-rules.js guards `<<<`
// only when the THIRD char is `<`; at the second `<` of `cat <<< x` the slice `<< x`
// matches the heredoc regex, so `x` becomes a heredoc tag and following lines are
// swallowed as body. Skipped until the module is fixed.
test.skip('executableText: herestrings (<<< word) are not heredocs (real bug: misfires on `<<< x`)', () => {
  assert.equal(executableText('cat <<< x'), 'cat <<< x\n');
});
