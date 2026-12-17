'use strict';
// Plan AG: four read-only role agents (probe, hands, test-runner, transcript-digest).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const NAMES = ['probe', 'hands', 'test-runner', 'transcript-digest'];
const FORBIDDEN = /^(write|edit|notebookedit|multiedit|send|fleet\b.*|mcp__fleet__.*)$/i;
const RESOLVER = fs.readFileSync(path.join(ROOT, 'scripts', 'resolve-dispatch.sh'), 'utf8');

function parse(name) {
  const file = path.join(ROOT, 'agents', `${name}.md`);
  assert.ok(fs.existsSync(file), `agents/${name}.md must exist`);
  const text = fs.readFileSync(file, 'utf8');
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(m, `agents/${name}.md must start with frontmatter`);
  const fm = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([a-z_-]+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2];
  }
  return { fm, body: text.slice(m[0].length), text };
}

for (const name of NAMES) {
  test(`${name}: frontmatter and read-only tool list`, () => {
    const { fm } = parse(name);
    assert.equal(fm.name, name);
    assert.ok(fm.description && fm.description.length > 20, 'description');
    assert.ok(fm.model, 'model');
    const tools = (fm.tools || '').split(',').map((s) => s.trim()).filter(Boolean);
    assert.ok(tools.length > 0, 'explicit tools list required');
    for (const t of tools) assert.ok(!FORBIDDEN.test(t), `${name} must not have tool ${t}`);
    assert.ok(!tools.includes('Agent'), 'no sub-dispatch');
  });
}

test('hands and test-runner role names exist in resolve-dispatch.sh', () => {
  for (const role of ['hands', 'test-runner']) {
    assert.match(RESOLVER, new RegExp(`DEFAULTS\\[${role}\\]=`), `${role} role in resolver`);
  }
});

test('transcript-digest maps to resolver role ar-analyst and refuses non-Claude chairs', () => {
  assert.match(RESOLVER, /DEFAULTS\[ar-analyst\]=/);
  const { body } = parse('transcript-digest');
  assert.match(body, /ar-analyst/);
  assert.match(body, /non-Claude/i);
  assert.match(body, /refuse/i);
  assert.match(body, /REFUSED/);
});

test('hands and test-runner state the role name they resolve to', () => {
  for (const role of ['hands', 'test-runner']) {
    assert.match(parse(role).body, new RegExp(`resolve-dispatch\\.sh --role ${role}`));
  }
});

test('transcript-digest masked-read rule is accessible to its tool list (pre-masked artifact route)', () => {
  // 01M9SR06SA6PV9V5EFM8JR9RHA review fix: transcript-digest has no Bash tool, so its
  // masked-read rule must not demand running node/grep itself. The caller produces the masked
  // copy (safe-inspect text mode) and names it in the brief; the agent reads only that artifact.
  const { fm, body } = parse('transcript-digest');
  const tools = new Set(String(fm.tools || '').split(',').map((s) => s.trim()).filter(Boolean));
  const rule = body.split('\n').find((l) => l.startsWith('4. **Result files'));
  assert.ok(rule, 'transcript-digest must carry the masked-read rule');
  if (!tools.has('Bash')) {
    // No Bash: the rule must not instruct the agent to run the masker or grep itself.
    assert.doesNotMatch(rule, /read it with `node scripts\/safe-inspect\.js text/, 'rule demands a Bash-only route');
    assert.doesNotMatch(rule, /`grep -c`|`grep -l`/, 'rule demands Bash-only grep');
  }
  assert.match(rule, /pre-masked artifact/, 'rule must name the caller-supplied masked artifact');
  assert.match(rule, /refuse that part/, 'rule must carry the refuse-when-unmasked fallback');
});

test('case-owner (追件監督) is dispatch-authorized but file-edit-free, and passes claude-worker-agent-block', () => {
  // 01MA2H9B1SG4K6VAHM81KAK597: the new role may chase a dispatch to release (dispatch-hetero,
  // fleet dispatch/send/watch/task comment) but must never edit files; merge/release stay main-line.
  const { fm, body } = parse('case-owner');
  assert.equal(fm.name, 'case-owner');
  assert.ok(fm.description && fm.description.length > 20, 'description');
  assert.ok(fm.model, 'model');
  const tools = (fm.tools || '').split(',').map((s) => s.trim()).filter(Boolean);
  assert.ok(tools.length > 0, 'explicit tools list required');
  // No file-edit channel: the four read-only agents must not have gained Write/Edit/Agent.
  for (const t of tools) assert.ok(!FORBIDDEN.test(t), `case-owner must not have tool ${t}`);
  assert.ok(!tools.includes('Agent'), 'no sub-dispatch');
  assert.ok(!tools.includes('Write') && !tools.includes('Edit'), 'no file-edit tools');
  // The body names the allowed dispatch commands and the main-line boundary.
  assert.match(body, /dispatch-hetero\.sh/, 'body must name dispatch-hetero.sh');
  assert.match(body, /fleet dispatch/, 'body must name fleet dispatch');
  assert.match(body, /fleet send/, 'body must name fleet send');
  assert.match(body, /fleet watch/, 'body must name fleet watch');
  assert.match(body, /fleet task comment/, 'body must name fleet task comment');
  assert.match(body, /No file edits/, 'body must carry the no-edit rule');
  assert.match(body, /main line/, 'body must keep merge/release with the main line');
  // Negative control on the gate side: the role passes claude-worker-agent-block ONLY as
  // subagent_type autopilot:case-owner — role-only would clear the gate without loading this
  // agent's frontmatter (the no-file-edit boundary), the ar-analyst bypass class.
  const guard = fs.readFileSync(path.join(ROOT, 'hooks', 'dispatch-model-guard.js'), 'utf8');
  assert.match(guard, /'autopilot:case-owner'/, 'CLAUDE_WORKER_ALLOW_TYPES must include autopilot:case-owner');
});
