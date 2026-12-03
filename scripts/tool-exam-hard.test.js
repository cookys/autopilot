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
