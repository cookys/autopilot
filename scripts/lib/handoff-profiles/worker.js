'use strict';
// Worker profile: the tasks this seat holds, its worktree and branch, uncommitted change count.
const { fleet, quota, gitSource, ID_RE, clipBytes } = require('./common.js');

function collect({ seat, timeoutMs, cwd, env }) {
  const o = { timeoutMs, cwd, env };
  const sources = {};
  const openIds = [];
  const r = fleet(['tasks', '--json'], o);
  if (!r.ok) sources.tasks = { status: 'unavailable', reason: r.reason };
  else {
    try {
      const j = JSON.parse(r.stdout);
      const list = Array.isArray(j) ? j : (j.tasks || []);
      const mine = list.filter((t) => JSON.stringify(t).includes(seat) && !/^(done|accepted|cancel|failed|rejected)/i.test(String(t.state || '')));
      const rows = mine.map((t) => `${t.task_id || ''} ${t.state || ''} ${t.title || ''}`);
      sources.tasks = { status: 'ok', ...quota(rows, 20) };
      for (const t of mine) if (ID_RE.test(String(t.task_id))) { ID_RE.lastIndex = 0; if (!openIds.includes(t.task_id)) openIds.push(t.task_id); } else ID_RE.lastIndex = 0;
    } catch { sources.tasks = { status: 'unavailable', reason: 'bad json' }; }
  }
  sources.git = gitSource(o);
  const summary = clipBytes(`worker tasks=${sources.tasks.total === undefined ? 'n/a' : sources.tasks.total} branch=${sources.git.branch || 'n/a'} dirty=${sources.git.dirty_files}`, 160);
  return { sources, hub_truncated: false, open_ids: openIds.slice(0, 20), summary, last_operator: '' };
}

module.exports = { collect };
