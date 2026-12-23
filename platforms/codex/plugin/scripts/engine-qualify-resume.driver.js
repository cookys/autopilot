'use strict';
// engine-qualify-resume.driver.js — ONE qualification sitting per invocation,
// for engine-qualify-resume.test.js. The interrupted and the resumed sitting
// of a resume MUST be different processes (the "original sitting still
// running" refusal is identity-based), so the test chains these drivers.
// Reports { result, error, counterDelta, journalMeta, journalPath,
// progressLines } over IPC. The fake adapter (written by the test) reads
// QUAL_JOURNAL_DIR / QUAL_COUNT_FILE from the environment.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = JSON.parse(process.env.SCENARIO_CONFIG);

function readCounter(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).n;
  } catch {
    return 0;
  }
}

function main() {
  if (config.noSeed) delete process.env.AUTOPILOT_QUALIFY_SEED;
  else process.env.AUTOPILOT_QUALIFY_SEED = config.seed;
  const { runConsultQualification, runDiscussQualification } = require('./engine-qualify');
  const qualifyJournal = require('./lib/qualify-journal');
  if (config.negative) {
    // NEGATIVE CONTROL: retake a recorded transport fault instead of
    // replaying it — the equivalence must turn red under this mutation.
    qualifyJournal.shouldReplayRecord = (record) => record.result.ok !== false;
  }
  const store = path.join(config.storeRoot, 'store');
  const rawDir = path.join(config.storeRoot, 'raw');
  const journalDir = path.join(store, 'journals');
  process.env.QUAL_JOURNAL_DIR = journalDir;
  process.env.QUAL_COUNT_FILE = config.counterFile;
  const counterBefore = readCounter(config.counterFile);
  const progressFile = path.join(rawDir, `${config.role}-progress.jsonl`);
  const countProgress = () => {
    try {
      return fs.readFileSync(progressFile, 'utf8').split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  const progressBefore = countProgress();
  const options = {
    role: config.role,
    trials: 2,
    execute: true,
    engine: 'resume-engine',
    model: 'resume-model-exact',
    modelVersion: '1',
    runner: 'resume-runner',
    runnerVersion: '1',
    family: 'test-family',
    harnessVersion: 'resume-harness-v1',
    effort: 'high',
    // Capability identity demands real SHA-256 digests (64 hex chars).
    promptConfigHash: crypto.createHash('sha256').update('resume-prompt-config').digest('hex'),
    semanticFingerprint: crypto.createHash('sha256').update('resume-semantic').digest('hex'),
    containmentFingerprint: crypto.createHash('sha256').update('resume-containment').digest('hex'),
    panelReadOnlyBinds: [],
    panelEnvironment: [],
    providerEnvironment: ['QUAL_JOURNAL_DIR', 'QUAL_COUNT_FILE'],
    remoteProvider: 'fake-resume-provider',
    remoteProviderCmd: `${process.execPath} ${config.adapterPath}`,
    remoteTimeoutMs: 60_000,
    store,
    rawDir,
    testAdministrationsOverride: 1,
    testWallSecondsOverride: 3600,
  };
  if (config.truncateAfterCases !== undefined && config.truncateAfterCases !== null) {
    options.testTruncateAfterCases = config.truncateAfterCases;
  }
  if (config.resumeFrom) options.resumeFrom = config.resumeFrom;
  const run = config.role === 'consult' ? runConsultQualification : runDiscussQualification;
  let result = null;
  let error = null;
  try {
    result = run(options);
  } catch (err) {
    error = err.message;
  }
  const counterAfter = readCounter(config.counterFile);
  let journalMeta = null;
  let journalPath = null;
  if (fs.existsSync(journalDir)) {
    const files = fs.readdirSync(journalDir)
      .filter((f) => f.startsWith('qualify-') && f.endsWith('.jsonl'))
      .sort((a, b) => fs.statSync(path.join(journalDir, a)).mtimeMs
        - fs.statSync(path.join(journalDir, b)).mtimeMs);
    if (files.length > 0) {
      journalPath = path.join(journalDir, files[files.length - 1]);
      const parsed = fs.readFileSync(journalPath, 'utf8').split('\n')
        .filter(Boolean).map((line) => JSON.parse(line));
      journalMeta = {
        records: parsed.filter((line) => line.type === 'case').length,
        hasDone: parsed.some((line) => line.type === 'done'),
        fingerprint: parsed[0].fingerprint,
        nonce: parsed[0].run_nonce,
      };
    }
  }
  let progressLines = countProgress() - progressBefore;
  process.send({
    result,
    error,
    counterDelta: counterAfter - counterBefore,
    journalMeta,
    journalPath,
    progressLines,
  });
  process.disconnect();
  process.exit(0);
}

try {
  main();
  process.exit(0);
} catch (error) {
  process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
  process.exit(1);
}
