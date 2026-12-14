'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('./bash-lexer.js');

const words = (cmd) => L.lex(cmd).segs.map((s) => s.words.map((w) => w.text));

test('lex splits simple commands and keeps quoted text as one word', () => {
  assert.deepEqual(words("fleet task show 'a b' && echo ok"), [['fleet', 'task', 'show', 'a b'], ['echo', 'ok']]);
});

test('lex joins backslash-newline, keeps escaped spaces, and drops a # comment', () => {
  assert.deepEqual(words('fleet \\\ntask go ID'), [['fleet', 'task', 'go', 'ID']]);
  assert.deepEqual(words('fleet task go ID --scope abc\\ 約束符合:\\ yes'), [['fleet', 'task', 'go', 'ID', '--scope', 'abc 約束符合: yes']]);
  assert.deepEqual(words('fleet task go ID --scope nope # --scope "約束符合: yes"'), [['fleet', 'task', 'go', 'ID', '--scope', 'nope']]);
  assert.deepEqual(words('echo a#b'), [['echo', 'a#b']]);
});

test('lex flags a substitution and lexes its inner text on its own', () => {
  const r = L.lex('echo $(fleet task cancel X)');
  assert.equal(r.segs[0].words[1].dyn, true);
  assert.deepEqual(r.subs, ['fleet task cancel X']);
});

test('normalize drops env assignments and wrappers', () => {
  const w = L.lex('A=1 timeout 60 nice -n 5 fleet task show X').segs[0].words;
  assert.equal(L.normalize(w)[0].text, 'fleet');
});

test('stripHeredocs and commandText drop heredoc bodies and comments', () => {
  const cmd = 'cat <<EOF\nfleet task cancel BODY\nEOF\necho hi # fleet task cancel C';
  assert.doesNotMatch(L.stripHeredocs(cmd), /BODY/);
  assert.doesNotMatch(L.commandText(cmd), /BODY|cancel C/);
  assert.match(L.commandText(cmd), /echo hi/);
});

test('shellScriptBody reads bash -c and eval bodies, null otherwise', () => {
  assert.equal(L.shellScriptBody(L.lex("bash -c 'echo x'").segs[0].words), 'echo x');
  assert.equal(L.shellScriptBody(L.lex('eval echo y').segs[0].words), 'echo y');
  assert.equal(L.shellScriptBody(L.lex('ls -c').segs[0].words), null);
});

test('stdoutDiverted sees redirects, matchParen finds the closing paren', () => {
  assert.equal(L.stdoutDiverted(L.lex('echo a > f').segs[0].words), true);
  assert.equal(L.stdoutDiverted(L.lex('echo a 2>&1').segs[0].words), false);
  const s = 'x $(a (b) c) d';
  assert.equal(L.matchParen(s, s.indexOf('(')), s.indexOf(') d'));
  assert.equal(L.matchParen('$(never closes', 1), -1);
});
