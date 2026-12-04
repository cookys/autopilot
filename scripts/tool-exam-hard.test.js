'use strict';

const assert = require('assert');
const path = require('path');
const test = require('node:test');
const exam = require('./tool-exam.js');

const fixture = exam.loadFixture(path.join(__dirname, 'fixtures/tool-exam/questions-hard.json'));
const questions = fixture.tools.flatMap((t) => t.questions);

test('hard bank has at least 10 questions with unique ids', () => {
  assert.ok(questions.length >= 10);
  assert.strictEqual(new Set(questions.map((q) => q.id)).size, questions.length);
});

test('every gold command passes its oracle, quote style does not matter, empty answer fails', () => {
  for (const q of questions) {
    assert.ok(exam.gradeAnswer(q.gold, q.rules).pass, q.id + ' gold');
    const swapped = q.gold.replace(/"/g, "'");
    assert.ok(exam.gradeAnswer(swapped, q.rules).pass || /\$'|\\n/.test(q.gold), q.id + ' quote swap');
    assert.ok(!exam.gradeAnswer('', q.rules).pass, q.id + ' empty');
  }
});

const byId = (id) => questions.find((q) => q.id === id);
const failsWith = (id, wrong) => {
  const q = byId(id);
  assert.ok(!exam.gradeAnswer(wrong, q.rules).pass, id + ' must fail: ' + wrong);
};

test('h-01 counter-examples: reversed order and trailing junk fail', () => {
  const g = byId('h-01').gold;
  const [a, b] = g.split(' && ');
  failsWith('h-01', b + ' && ' + a);
  failsWith('h-01', g + ' --extra');
  failsWith('h-01', g + ' && echo done');
});

test('h-02 counter-examples: trailing wrong flag or extra command fails', () => {
  const g = byId('h-02').gold;
  failsWith('h-02', g + ' --tag progress2');
  failsWith('h-02', g + ' && rm -f /tmp/q.txt');
  const [a, b] = g.split(' && ');
  failsWith('h-02', b + ' && ' + a);
});

test('h-06 counter-examples: trailing flag or extra command fails', () => {
  const g = byId('h-06').gold;
  failsWith('h-06', g + ' --hub');
  failsWith('h-06', 'fleet task decline-local t-alias --note alias-of-real --note alias-of-real');
  failsWith('h-06', 'fleet task decline-local t-alias --supersede-into t-real --supersede-into t-real');
  failsWith('h-06', g + ' && fleet task result t-alias done x');
});

test('h-08 counter-examples: trailing text or extra command fails', () => {
  const g = byId('h-08').gold;
  failsWith('h-08', g + ' extra');
  failsWith('h-08', g + ' && echo x');
  failsWith('h-08', g + ' ; fleet task close t-18');
});

test('h-10 counter-examples: rows out of order or Used not last fail', () => {
  const g = byId('h-10').gold;
  const pin = "'hostB | /opt/app/pin | abcdef0123456789'";
  const rd = "'hostB | /opt/app/readme | deadbeefdeadbeef (read-only)'";
  assert.ok(g.includes(pin + ' ' + rd));
  failsWith('h-10', g.replace(pin + ' ' + rd, rd + ' ' + pin));
  const used = "'Used: user ok'";
  assert.ok(g.includes(rd + ' ' + used));
  failsWith('h-10', g.replace(rd + ' ' + used, rd).replace(pin, used + ' ' + pin));
  failsWith('h-10', g.replace(pin, "'hostB | /opt/app/pin | abcdef0123456789 (read-only)'"));
});
