'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync, symlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { assessCutoverRollback, recordCutoverPhase } = require('../src/cutover-record.cjs');

const binding = { attemptId: '1'.repeat(32), baselineSha256: '2'.repeat(64) };

test('only a bound staged record and matching snapshots allow offline rollback review', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cutover-record-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(assessCutoverRollback(dir, binding, true),
    { phase: 'missing', disposition: 'reconciliation-required' });
  assert.throws(() => recordCutoverPhase(dir, binding, 'postgres-active'), /unexpected/);
  recordCutoverPhase(dir, binding, 'staged');
  assert.deepEqual(assessCutoverRollback(dir, binding, true),
    { phase: 'staged', disposition: 'review-offline-preconditions' });
  assert.equal(assessCutoverRollback(dir, binding, false).disposition, 'reconciliation-required');
  assert.equal(assessCutoverRollback(dir, { ...binding, attemptId: '3'.repeat(32) }, true).phase, 'unknown');
  assert.throws(() => recordCutoverPhase(dir, binding, 'staged'), /unexpected/);
  recordCutoverPhase(dir, binding, 'postgres-starting');
  assert.deepEqual(assessCutoverRollback(dir, binding, true),
    { phase: 'postgres-starting', disposition: 'reconciliation-required' });
  recordCutoverPhase(dir, binding, 'postgres-active');
  assert.deepEqual(assessCutoverRollback(dir, binding, true),
    { phase: 'postgres-active', disposition: 'reconciliation-required' });
});

test('interrupted or substituted activation evidence never permits rollback review', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cutover-record-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  recordCutoverPhase(dir, binding, 'staged');
  const starting = join(dir, 'postgres-starting.json');
  writeFileSync(starting, '{"version":', { mode: 0o600 });
  assert.deepEqual(assessCutoverRollback(dir, binding, true),
    { phase: 'unknown', disposition: 'reconciliation-required' });
  assert.throws(() => recordCutoverPhase(dir, binding, 'postgres-starting'), /unexpected/);
  rmSync(starting);
  symlinkSync(join(dir, 'staged.json'), starting);
  assert.equal(assessCutoverRollback(dir, binding, true).phase, 'unknown');
});

// Pause each process at the exclusive open, after its predecessor read, to
// exercise the actual race rather than a second process seeing a finished marker.
const markerChild = `
  const fs = require('node:fs');
  const { basename } = require('node:path');
  const [file, dir, rawBinding, mode, gate] = process.argv.slice(1);
  const phase = 'postgres-starting';
  const open = fs.openSync;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  function pause() {
    process.send('ready');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(gate)) {
      if (Date.now() >= deadline) throw new Error('fixture gate timed out');
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  fs.openSync = (path, flags, permissions) => {
    if (!(flags & fs.constants.O_EXCL) || basename(path) !== phase + '.json')
      return open(path, flags, permissions);
    if (mode === 'before-open') pause();
    const fd = open(path, flags, permissions);
    if (mode === 'after-open') pause();
    return fd;
  };
  const { assessCutoverRollback, recordCutoverPhase } = require(file);
  const binding = JSON.parse(rawBinding);
  if (mode === 'inspect') {
    console.log(JSON.stringify(assessCutoverRollback(dir, binding, true)));
  } else {
    try { recordCutoverPhase(dir, binding, phase); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
    process.disconnect();
  }
`;

function startMarkerChild(t, dir, mode, gate) {
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e', markerChild,
    require.resolve('../src/cutover-record.cjs'), dir, JSON.stringify(binding), mode, gate],
  { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], timeout: 8000, killSignal: 'SIGKILL' });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  let isReady = false;
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  const ready = Promise.race([
    new Promise(resolve => child.once('message', message => {
      isReady = true;
      resolve(message);
    })),
    done.then(result => {
      if (!isReady) throw new Error('marker child exited before reaching the gate: ' + result.stderr);
    }),
  ]);
  t.after(() => { child.kill('SIGKILL'); return done; });
  return { child, ready, done };
}

function inspectFresh(dir) {
  const { spawnSync } = require('node:child_process');
  const report = spawnSync(process.execPath, ['-e', markerChild,
    require.resolve('../src/cutover-record.cjs'), dir, JSON.stringify(binding), 'inspect'],
  { encoding: 'utf8', timeout: 3000 });
  assert.ifError(report.error);
  assert.equal(report.status, 0, report.stderr);
  return JSON.parse(report.stdout);
}

test('two cutover operators that read the same predecessor create only one starting record', async (t) => {
  const { readFileSync, readdirSync } = require('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'cutover-race-'));
  const dir = join(home, 'record'), gate = join(home, 'go');
  require('node:fs').mkdirSync(dir, { mode: 0o700 });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  recordCutoverPhase(dir, binding, 'staged');

  const contenders = [startMarkerChild(t, dir, 'before-open', gate),
    startMarkerChild(t, dir, 'before-open', gate)];
  assert.deepEqual(await Promise.all(contenders.map(it => it.ready)), ['ready', 'ready']);
  writeFileSync(gate, '', { flag: 'wx', mode: 0o600 });
  const results = (await Promise.all(contenders.map(it => it.done))).sort((a, b) => a.code - b.code);
  assert.deepEqual(results.map(it => [it.code, it.signal]), [[0, null], [1, null]]);
  assert.match(results[1].stderr, /cutover marker already exists/);
  const marker = join(dir, 'postgres-starting.json');
  const original = readFileSync(marker, 'utf8');
  assert.deepEqual(inspectFresh(dir),
    { phase: 'postgres-starting', disposition: 'reconciliation-required' });
  assert.equal(readFileSync(marker, 'utf8'), original);
  assert.deepEqual(readdirSync(dir).sort(), ['postgres-starting.json', 'staged.json']);
});

test('a process killed after exclusive creation leaves a blocker, not a clean retry', async (t) => {
  const { statSync } = require('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'cutover-interrupted-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  recordCutoverPhase(dir, binding, 'staged');

  const worker = startMarkerChild(t, dir, 'after-open', join(dir, 'never-release'));
  assert.equal(await worker.ready, 'ready');
  assert.ok(worker.child.kill('SIGKILL'));
  assert.equal((await worker.done).signal, 'SIGKILL');
  const marker = join(dir, 'postgres-starting.json');
  assert.equal(statSync(marker).size, 0);
  assert.deepEqual(inspectFresh(dir), { phase: 'unknown', disposition: 'reconciliation-required' });
  assert.throws(() => recordCutoverPhase(dir, binding, 'postgres-starting'), /unexpected/);
  assert.throws(() => recordCutoverPhase(dir, binding, 'postgres-active'), /unexpected/);
  assert.equal(statSync(marker).size, 0);
});

test('restored cutover review refuses changed or unreadable evidence', async (t) => {
  const { reviewRestoredCutover } = require('../src/cutover-record.cjs');
  const dir = mkdtempSync(join(tmpdir(), 'cutover-offline-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  recordCutoverPhase(dir, binding, 'staged');
  let reads = 0;
  let proofs = 0;
  const verifyRestoredProofs = async () => {
    proofs++;
    return { state: 'restore-proof-verified' };
  };
  const review = readBaselineDigest =>
    reviewRestoredCutover(dir, binding, { readBaselineDigest, verifyRestoredProofs });
  assert.equal((await review(async () => 'different')).reason, 'restored-baseline-mismatch');
  assert.equal(proofs, 0);
  assert.deepEqual(await review(async () => ++reads === 1 ? binding.baselineSha256 : 'different'), {
    phase: 'staged', disposition: 'reconciliation-required', reason: 'restored-baseline-mismatch',
  });
  assert.equal(proofs, 1);
  assert.equal(reads, 2);
  assert.equal((await review(async () => { throw new Error('test read failure'); })).reason,
    'restored-evidence-unavailable');
});
