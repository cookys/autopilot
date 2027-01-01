'use strict';

// showcase-from-handin.js — the consumption end of the 「給操作員看：」 line.
//
// A hand-in text is written for the ticket; the showcase card is written for
// the operator. The one sentence that belongs on both is the standalone
// 「給操作員看：」 line (lib/operator-line.js is the single rule for reading
// and validating it), and the cover is the first image attachment. This
// module turns a hand-in text + its attachments into the SHOWCASE.json fields
// the publisher already consumes: `log[0]` is the card description and
// `images[0]` is the cover (portal intake `_showcase_meta` / pages
// `_card_thumb`). No new SHOWCASE.json field, no portal change.
//
// Contract:
//   showcaseMetaFromHandin(text, attachments) -> { log, images } | null
//     null when no VALID operator line exists: the card then shows no
//     description at all, and the caller must not invent one from the title.
//     log: the sentence first, then the hand-in's other non-empty lines
//          (operator lines excluded), capped at 5 entries.
//     images: image attachments only, in attachment order, capped at 4.
//   buildShowcaseSpec({ title, seat, updatedAt, handinText, attachments, entry })
//     -> a SHOWCASE.json object, or null when there is no valid operator line.
//   writeShowcaseSpec(root, spec) -> writes <root>/SHOWCASE.json (UTF-8 JSON).
//     Returns the path written. The caller owns pages/ and the attachment
//     files themselves.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { LINE_RE, firstValidOperatorLine } = require('./operator-line');
const showcasePublish = require('./showcase-publish');
const { versionFromOutput } = require('./showcase-seat-copy');

const IMAGE_RE = /\.(?:png|jpe?g|gif|webp|svg|avif)$/i;
const LOG_MAX = 5;
const IMAGES_MAX = 4;

function showcaseMetaFromHandin(text, attachments) {
  const sentence = firstValidOperatorLine(text);
  if (sentence === null) return null;
  const rest = [];
  if (typeof text === 'string') {
    for (const line of text.split(/\r\n|\r|\n/)) {
      const trimmed = line.trim();
      if (!trimmed || LINE_RE.test(line)) continue;
      rest.push(trimmed);
    }
  }
  const log = [sentence].concat(rest).slice(0, LOG_MAX);
  const images = (Array.isArray(attachments) ? attachments : [])
    .filter((item) => typeof item === 'string' && IMAGE_RE.test(item.trim()))
    .map((item) => item.trim())
    .slice(0, IMAGES_MAX);
  return { log, images };
}

// The project name for a repo path: the origin remote's repo name first
// (a worktree's top-level basename is the worktree directory, not the repo),
// then the git top-level basename, then the path basename. Null for no path.
// SHOWCASE.json's `seat` is a display label, not an address: a full seat
// address (ns/courier/member) is refused downstream as a hostname, so the
// generator writes the project name instead. Never write an address here.
function projectNameForRepo(repoPath) {
  if (!repoPath || typeof repoPath !== 'string') return null;
  const git = (args) => {
    try {
      const r = spawnSync('git', ['-C', repoPath, ...args],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 });
      return r && r.status === 0 ? String(r.stdout || '').trim() : '';
    } catch { return ''; }
  };
  const remote = git(['remote', 'get-url', 'origin']).replace(/\/+$/, '').replace(/\.git$/, '');
  if (remote) return path.basename(remote) || null;
  const top = git(['rev-parse', '--show-toplevel']);
  if (top) return path.basename(top) || null;
  return path.basename(repoPath) || null;
}

function buildShowcaseSpec({ title, seat, updatedAt, handinText, attachments, entry, repo } = {}) {
  const meta = showcaseMetaFromHandin(handinText, attachments);
  if (meta === null) return null;
  // An address-shaped seat (contains '/') is replaced by the project name;
  // a plain label without '/' is already a display name and passes through.
  if (typeof seat === 'string' && seat.includes('/')) seat = projectNameForRepo(repo) || '';
  const spec = {
    seat,
    title,
    updated_at: updatedAt,
    log: meta.log,
    images: meta.images,
  };
  if (typeof entry === 'string' && entry) spec.entry = entry;
  return spec;
}

function writeShowcaseSpec(root, spec) {
  const file = path.join(root, 'SHOWCASE.json');
  fs.writeFileSync(file, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  return file;
}

// The production entry: refresh <dir>/SHOWCASE.json from a hand-in result.
// Valid line -> the spec is written (log[0] = the sentence, images[0] = the
// first image attachment), and the sentence is recorded in a sidecar
// (`operator-line.json` next to SHOWCASE.json) so a later clear can tell a
// description WE wrote from a hand-written first log entry. No valid line ->
// only when the current log[0] matches the sidecar do we drop it; otherwise
// the file is left alone, so clearing twice never eats unrelated entries.
// A clear write failure is reported as clear_failed: the caller must skip
// publishing the unchanged file. The hand-in itself is never blocked.
// `dir` is normalized to an absolute path first: a relative dir must not be
// resolved again against the publisher's own cwd (demo/demo).
const SIDECAR = 'operator-line.json';

function refreshShowcaseFromHandin({ dir, result, attachments, meta } = {}) {
  const absDir = path.resolve(String(dir || '.'));
  const spec = buildShowcaseSpec({
    ...meta,
    handinText: result && typeof result.handin_text === 'string' ? result.handin_text : '',
    attachments,
  });
  // A spec whose log would fall below the publisher's 3-entry minimum is not
  // publishable; fall through to the clear path instead of writing it.
  if (spec && spec.log.length >= 3) {
    // Preserve hand-maintained fields the hand-in does not produce (entry,
    // links, visibility) instead of replacing the whole file with a subset.
    // Only a missing file means "nothing to preserve": an unreadable or
    // unparsable existing spec aborts the rewrite rather than silently
    // dropping those fields.
    try {
      const existing = JSON.parse(fs.readFileSync(path.join(absDir, 'SHOWCASE.json'), 'utf8'));
      for (const key of ['entry', 'links', 'visibility']) {
        if (spec[key] === undefined && existing && existing[key] !== undefined) spec[key] = existing[key];
      }
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        /* no existing spec: nothing to preserve */
      } else {
        return { written: false, cleared: false, preserve_failed: true, error: String((error && error.message) || error) };
      }
    }
    writeShowcaseSpec(absDir, spec);
    fs.writeFileSync(path.join(absDir, SIDECAR), `${JSON.stringify({ sentence: spec.log[0] })}\n`, 'utf8');
    return { written: true, cleared: false, spec };
  }
  const file = path.join(absDir, 'SHOWCASE.json');
  const sidecar = path.join(absDir, SIDECAR);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch { return { written: false, cleared: false }; } // no existing spec: nothing stale
  let data;
  try {
    data = JSON.parse(raw);
  } catch { return { written: false, cleared: false }; }
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
  } catch { marker = null; }
  if (!data || !Array.isArray(data.log) || data.log.length === 0
    || !marker || data.log[0] !== marker.sentence) {
    return { written: false, cleared: false }; // not a description we wrote: do not touch it
  }
  // Rebuild the log from the current hand-in's other lines (the same source
  // a fresh build uses), never by promoting an old evidence line into the
  // description slot. Fewer than 3 lines cannot form a publishable log, so
  // fail the clear and keep the marker for a retry with a fuller hand-in.
  const rest = [];
  const handinText = result && typeof result.handin_text === 'string' ? result.handin_text : '';
  for (const line of handinText.split(/\r\n|\r|\n/)) {
    const trimmed = line.trim();
    if (!trimmed || LINE_RE.test(line)) continue;
    if (!rest.includes(trimmed)) rest.push(trimmed);
  }
  if (rest.length < 3) {
    return { written: false, cleared: false, clear_failed: true, clear_skipped: 'log_too_short',
      error: `current hand-in has ${rest.length} log line(s), need >= 3` };
  }
  // Fail before touching anything if the target is not writable: the marker
  // must survive a failed clear so a retry can still identify the stale entry.
  try {
    fs.accessSync(file, fs.constants.W_OK);
  } catch (error) {
    return { written: false, cleared: false, clear_failed: true, error: String(error.message || error) };
  }
  data.log = rest.slice(0, LOG_MAX);
  // Move the marker aside BEFORE writing (rename, not delete): if the move
  // fails, abort with the file untouched, so a shifted log is never left with
  // its marker still present (which would let the next clear delete one entry
  // too many). Keeping it as a rename backup also makes restore allocation-free
  // on a failed write, so a full disk cannot strand the entry markerless.
  const markerBak = `${sidecar}.bak-${process.pid}`;
  try {
    fs.renameSync(sidecar, markerBak);
  } catch (error) {
    return { written: false, cleared: false, clear_failed: true, error: String(error.message || error) };
  }
  // Atomic write (temp + rename): a failed write never leaves a partially
  // written file. Preserve the original permissions on the replacement.
  const tmp = `${file}.tmp-${process.pid}`;
  let origMode;
  try { origMode = fs.statSync(file).mode & 0o777; } catch { origMode = null; }
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    if (origMode !== null) fs.chmodSync(tmp, origMode);
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    try { fs.renameSync(markerBak, sidecar); } catch { /* best effort */ }
    return { written: false, cleared: false, clear_failed: true, error: String(error.message || error) };
  }
  // The entry is already cleared; a leftover backup is inert (nothing reads
  // *.bak-*), so a removal failure here does not block the clear.
  try { fs.rmSync(markerBak, { force: true }); } catch { /* best effort */ }
  return { written: true, cleared: true };
}

// Publish <dir> through the embedded publisher (the same resolution as
// showcase-publish.js). Never throws: { status, url?, detail? }.
function publishShowcaseDir(dir, env = process.env) {
  try {
    const absDir = path.resolve(String(dir || '.'));
    const resolved = showcasePublish.resolvePublisherBin({ env, repo: absDir });
    if (!resolved.ok) return { status: 'publisher_missing', detail: resolved.detail };
    const result = spawnSync(resolved.bin, [absDir], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, cwd: absDir, env,
    });
    if (!result || result.error) return { status: 'failed', detail: String(result && result.error ? result.error.message : 'publisher failed to start') };
    const status = result.status === null ? 1 : result.status;
    if (status !== 0) {
      return { status: 'failed', detail: [showcasePublish.fullText(result.stdout), showcasePublish.fullText(result.stderr)].filter(Boolean).join('\n') || `showcase-publish exited ${status}` };
    }
    const urlMatch = /\/open\/[0-9a-fA-F]{32}/.exec(`${result.stdout || ''}\n${result.stderr || ''}`);
    const version = versionFromOutput(result.stdout);
    return { status: 'published', ...(urlMatch ? { url: urlMatch[0] } : {}), ...(version === null ? {} : { version }) };
  } catch (error) {
    return { status: 'failed', detail: String(error.message || error) };
  }
}

module.exports = { showcaseMetaFromHandin, buildShowcaseSpec, writeShowcaseSpec, refreshShowcaseFromHandin, publishShowcaseDir, projectNameForRepo };
