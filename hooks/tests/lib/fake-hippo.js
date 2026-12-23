#!/usr/bin/env node
'use strict';
// Fake hippo binary for hooks/tests/project-record-hippomask.test.sh. State lives in
// <repo>/.hippo/fake-store.json, which models the real store's JSON shapes closely
// enough for project-record.js, lib/hippo.js and check-backlog-entries.js to exercise
// them: records carry id, kind, type, title, status, tags, body, actor (the writer:
// HIPPO_ACTOR when set, else the repo's git user.name, like the real hippo), provenance and
// the `key:<16 hex>` tag that makes execute() idempotent. decision-ledger-mirror.test.sh runs against
// it too (no real hippo needed); `list --tag` filters by any tag, like the real binary. Supported: --version, check,
// init, new, list, show, related, link, close, edit, set. All output is one
// hippo/1 JSON document on stdout, so a missing flag means "not implemented".
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
let repo = process.cwd();
let rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--json') continue;
  if (args[i] === '-C') { repo = args[++i]; continue; }
  rest.push(args[i]);
}
const cmd = rest[0];
const storeFile = path.join(repo, '.hippo', 'fake-store.json');

function fail(exit, code, rule, message) {
  process.stdout.write(JSON.stringify({ schema: 'hippo/1', ok: false, data: null, warnings: [], error: { code, rule, message, file: null, hint: null } }) + '\n');
  process.exit(exit);
}
function ok(data, extra) {
  process.stdout.write(JSON.stringify(Object.assign({ schema: 'hippo/1', ok: true, data, warnings: [] }, extra || {})) + '\n');
  process.exit(0);
}
function load() {
  try { return JSON.parse(fs.readFileSync(storeFile, 'utf8')); }
  catch { return { records: [], edges: [], seq: 0 }; }
}
function save(s) { fs.writeFileSync(storeFile, JSON.stringify(s, null, 2) + '\n'); }
function nextId(s) {
  // 26 chars, Crockford base32, no I/L/O/U: the writer refuses anything else.
  s.seq += 1;
  const digits = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let n = s.seq;
  let tail = '';
  for (let i = 0; i < 2; i++) { tail = digits[n % 32] + tail; n = Math.floor(n / 32); }
  return '01ARZ3NDEKTSV4RRFFQ69G5F' + tail;
}
function readStdin() { return fs.readFileSync(0, 'utf8'); }
function parseFlags(argv) {
  const f = {}; const pos = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const name = argv[i].slice(2);
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) { f[name] = true; }
      else {
        const v = argv[++i];
        if (Object.prototype.hasOwnProperty.call(f, name)) f[name] = [].concat(f[name], v);
        else f[name] = v;
      }
    } else pos.push(argv[i]);
  }
  return { f, pos };
}
function findById(s, id) { return s.records.find((r) => r.id === id); }
// The real hippo stamps every record with the writer: HIPPO_ACTOR when set, else the repo's git user.name.
function writerActor() {
  if (process.env.HIPPO_ACTOR) return process.env.HIPPO_ACTOR;
  const r = spawnSync('git', ['-C', repo, 'config', 'user.name'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
}

if (cmd === '--version') { process.stdout.write('hippo 0.2.2 (fake)\n'); process.exit(0); }
if (cmd === 'init') {
  const { f } = parseFlags(rest.slice(1));
  fs.mkdirSync(path.join(repo, '.hippo'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hippo', 'repo.toml'), `id = "${f.id || 'fake'}"\n`);
  save({ records: [], edges: [], seq: 0 });
  ok({ id: f.id || 'fake' });
  process.exit(0);
}
if (cmd === 'check') { ok({ problems: [] }); process.exit(0); }

const s = load();
if (cmd === 'new') {
  const { f, pos } = parseFlags(rest.slice(1));
  // Idempotent like the real hippo: `new --key <k>` on an existing key returns that record, it does not
  // create a second one. Callers (plan upsert) rely on this for reruns.
  if (f.key) {
    const existing = s.records.find((r) => (r.tags || []).includes(`key:${f.key}`));
    if (existing) ok({ ids: [existing.id] });
  }
  const kind = pos[0];
  const body = f['body-file'] === '-' ? readStdin() : (f['body-file'] ? fs.readFileSync(f['body-file'], 'utf8') : null);
  const tags = [];
  if (Array.isArray(f.tag)) tags.push(...f.tag); else if (typeof f.tag === 'string') tags.push(f.tag);
  if (Array.isArray(f.tags)) tags.push(...f.tags); else if (typeof f.tags === 'string') tags.push(f.tags);
  const rec = {
    id: nextId(s), kind, type: f.type || null, title: f.title || '', status: f.status || 'open',
    area: f.area || null, milestone: f.milestone || null, tags, body,
    actor: writerActor(),
    provenance: null, relations: [], created: '2026-11-09T12:00:00.000Z', updated: '2026-11-09T12:00:00.000Z',
  };
  if (f.key) tags.push(`key:${f.key}`);
  s.records.push(rec); save(s);
  ok({ ids: [rec.id] });
  process.exit(0);
}
if (cmd === 'list') {
  const { f } = parseFlags(rest.slice(1));
  let recs = s.records.slice();
  if (typeof f.tag === 'string') recs = recs.filter((r) => (r.tags || []).includes(f.tag));
  const limit = Number(f.limit || 50);
  ok({ records: recs.slice(0, limit), total: recs.length });
  process.exit(0);
}
if (cmd === 'show') {
  const rec = findById(s, rest[1]);
  if (!rec) fail(4, 'not_found', null, `no record ${rest[1]}`);
  ok({ record: rec });
  process.exit(0);
}
if (cmd === 'related') {
  const { f } = parseFlags(rest.slice(2));
  const edges = s.edges.filter((e) => (e.source === rest[1] || e.target === rest[1]) && (!f.rel || e.rel === f.rel));
  ok({ edges });
  process.exit(0);
}
if (cmd === 'link') {
  const { f } = parseFlags(rest.slice(3));
  // The real hippo accepts `git:<sha>` and `fleet:<address>#<report>` targets besides record ids
  // (project-record.js links implemented_by git:<sha> and reported_by fleet:<...>); accept both.
  const external = /^(git|fleet):/.test(rest[3]);
  if (!findById(s, rest[1]) || (!external && !findById(s, rest[3]))) fail(3, 'dangling', null, 'link target is not a record');
  const e = { source: rest[1], rel: rest[2], target: rest[3], state: 'present', link_ops: [1] };
  if (!s.edges.some((x) => x.source === e.source && x.rel === e.rel && x.target === e.target)) s.edges.push(e);
  save(s); ok({});
  process.exit(0);
}
if (cmd === 'close') {
  const rec = findById(s, rest[1]);
  if (!rec) fail(4, 'not_found', null, `no record ${rest[1]}`);
  rec.status = rest[2]; save(s); ok({});
  process.exit(0);
}
if (cmd === 'edit') {
  const { f } = parseFlags(rest.slice(2));
  const rec = findById(s, rest[1]);
  if (!rec) fail(4, 'not_found', null, `no record ${rest[1]}`);
  if (f['body-file'] === '-') rec.body = readStdin();
  save(s); ok({});
  process.exit(0);
}
if (cmd === 'set') {
  const rec = findById(s, rest[1]);
  if (!rec) fail(4, 'not_found', null, `no record ${rest[1]}`);
  const field = rest[2];
  if (field === 'provenance') {
    const { f } = parseFlags(rest.slice(3));
    rec.provenance = { kind: f.kind, value: f.value, locator: f.locator || null };
  } else if (field === 'tags') {
    const { f } = parseFlags(rest.slice(3));
    rec.tags = (rec.tags || []).filter((t) => !(Array.isArray(f.remove) ? f.remove.includes(t) : f.remove === t));
    const add = Array.isArray(f.add) ? f.add : (typeof f.add === 'string' ? [f.add] : []);
    for (const t of add) if (!rec.tags.includes(t)) rec.tags.push(t);
  } else if (field === 'type') rec.type = rest[3];
  else if (field === 'milestone') rec.milestone = rest[3];
  else if (field === 'status') rec.status = rest[3];
  save(s); ok({});
  process.exit(0);
}
fail(1, 'internal', null, `fake hippo: unsupported command ${cmd}`);
