#!/usr/bin/env node
'use strict';
require('./lib/test-tmp').isolateTmp('lrls-');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCAN = path.resolve(__dirname, 'lane-rule-landing-scan.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lrls-'));
const PHRASE = '長期規則短語甲';
const git = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
const repo = path.join(TMP, 'laneA');
git(TMP, 'init', '-q', repo);
fs.writeFileSync(path.join(repo, 'CLAUDE.md'), `# a\n- ${PHRASE}\n`);
git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'c');
const sha = git(repo, 'rev-parse', 'HEAD').stdout.trim();
const MAP = path.join(TMP, 'map.json');
fs.writeFileSync(MAP, JSON.stringify({ lanea: repo }));
const memo = (extra) => `---\ntype: feedback\n---\n lanea 一律要先跑測試。\n${extra}\n`;
const L = (landing) => `規則: ${PHRASE}\nlane: lanea\n落地: ${landing}`;

test('scan：列出既有未落地檔，乾淨目錄 exit 0', () => {
  const dir = path.join(TMP, 'scan'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bad.md'), memo(''));
  fs.writeFileSync(path.join(dir, 'good.md'), memo(L(`laneA@${sha}`)));
  fs.writeFileSync(path.join(dir, 'MEMORY.md'), '- index\n');
  const env = { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_LANE_REPO_MAP: MAP };
  const r = spawnSync(process.execPath, [SCAN, dir], { encoding: 'utf8', env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /bad\.md/); assert.doesNotMatch(r.stderr, /good\.md/);
  fs.rmSync(path.join(dir, 'bad.md'));
  assert.equal(spawnSync(process.execPath, [SCAN, dir], { encoding: 'utf8', env }).status, 0);
  assert.equal(spawnSync(process.execPath, [SCAN], { encoding: 'utf8', env }).status, 2);
});
