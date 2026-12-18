'use strict';
// hooks/tests/lib/probe-break.cjs — NODE_OPTIONS --require preload for status-runs-in-process.test.sh case 6.
//
// Makes `scripts/dispatch-status.js` runStatus fail for ONE named run, two ways, so a consumer's probe-error
// handling can be driven end-to-end:
//   BREAK_MODE=error  runStatus answers { error, run_id, manifest } — the shape it returns when the manifest
//                     cannot be read (reaper raced the tick: the manifest is gone by probe time).
//   BREAK_MODE=throw  runStatus THROWS — the shape an unguarded buildStatus produces on a manifest it cannot
//                     build; runStatus's contract says callers must not assume a throw-free call.
// BREAK_RUN_ID selects the run; every other run passes through untouched. Loaded via --require BEFORE the CLI,
// so the Module._load hook (same pattern as explicit-admission-preload.js) wraps the module the CLI will
// lazily require inside collectRuns — a plain require.cache injection cannot intercept a later require.
const path = require('path');

const rid = process.env.BREAK_RUN_ID || '';
const mode = process.env.BREAK_MODE || 'error';
// The CLI requires it by RELATIVE path ("../../scripts/dispatch-status" from src/status/cli.js), and a copy of
// the repo (the negative control) runs from its own tree — so match on the request's basename plus the module
// the hook itself resolved (the same file, whenever the preload ships inside that tree). Every other module
// passes through.
const isTarget = (request) => typeof request === 'string'
  && (path.basename(request) === 'dispatch-status' || path.basename(request) === 'dispatch-status.js');

const Module = require('module');
const origLoad = Module._load;
let patched = false;

Module._load = function load(request, parent, isMain) {
  const loaded = origLoad.apply(this, arguments);
  if (!patched && isTarget(request) && loaded && typeof loaded.runStatus === 'function') {
    patched = true;
    const real = loaded.runStatus;
    loaded.runStatus = function brokenRunStatus(runId, opts) {
      if (String(runId) === rid) {
        if (mode === 'throw') throw new Error(`probe-break: forced throw for ${rid}`);
        return { error: 'manifest not found or unreadable', run_id: runId, manifest: `${rid}.manifest.json (probe-break)` };
      }
      return real(runId, opts);
    };
  }
  return loaded;
};