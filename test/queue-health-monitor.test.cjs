'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createQueueHealthMonitor } = require('../src/queue-health-monitor.cjs');

const healthy = { state: 'queue-within-threshold', signals: [], capacity: 64, ready: 0,
  deferred: 0, readyAgeUnknown: 0, oldestReadyAgeMs: null, stalledAfterMs: 300_000 };
const overdue = { ...healthy, state: 'queue-needs-attention', ready: 1,
  signals: ['ready-receipt-overdue'], oldestReadyAgeMs: 300_000 };
const reply = (status, sample) => ({ status, stdout: JSON.stringify(sample), stderr: '', signal: null });

test('monitor cannot report healthy on startup failure, and ignores stale or duplicate poll results', () => {
  const { observe } = createQueueHealthMonitor();
  assert.deepEqual(observe(1, null), { state: 'queue-status-unavailable', openSignals: [] });
  const result = observe(2, reply(3, overdue));
  assert.deepEqual(result, { state: 'queue-needs-attention', openSignals: ['ready-receipt-overdue'] });
  result.openSignals.length = 0;
  assert.deepEqual(observe(4, { error: new Error('timeout') }),
    { state: 'queue-status-unavailable', openSignals: ['ready-receipt-overdue'] });
  for (const id of [3, 4]) {
    assert.deepEqual(observe(id, reply(0, healthy)),
      { state: 'queue-status-unavailable', openSignals: ['ready-receipt-overdue'] });
  }
  assert.deepEqual(observe(5, reply(0, healthy)), { state: 'queue-within-threshold', openSignals: [] });
  assert.deepEqual(observe(2, reply(3, overdue)), { state: 'queue-within-threshold', openSignals: [] });
});

test('malformed, incomplete and inconsistent successful-looking samples cannot clear alerts', () => {
  const { observe } = createQueueHealthMonitor();
  observe(1, reply(3, overdue));
  const invalid = [
    reply(2, healthy),
    reply(3, healthy),
    reply(0, { state: healthy.state, signals: [] }),
    reply(0, { ...overdue, state: healthy.state, signals: [] }),
    { ...reply(0, healthy), stderr: 'error' },
    { ...reply(0, healthy), stdout: '' },
    { ...reply(0, healthy), signal: 'SIGTERM' },
  ];
  for (const [i, sample] of invalid.entries()) {
    assert.deepEqual(observe(i + 2, sample),
      { state: 'queue-status-unavailable', openSignals: ['ready-receipt-overdue'] });
  }
});

test('private queue alert survives separate monitor processes and only fresh healthy clears it', t => {
  const { spawnSync } = require('node:child_process');
  const { mkdtempSync, rmSync, readFileSync, statSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const stateDirectory = mkdtempSync(join(tmpdir(), 'hedge-queue-alert-'));
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }));
  const modulePath = require.resolve('../src/queue-health-monitor.cjs');
  const run = samples => {
    const code = `
      const { createQueueHealthMonitor } = require(process.argv[1]);
      const monitor = createQueueHealthMonitor({ stateDirectory: process.argv[2] });
      console.log(JSON.stringify([monitor.current(), ...JSON.parse(process.argv[3])
        .map(([id, result]) => monitor.observe(id, result))]));
    `;
    const result = spawnSync(process.execPath, ['-e', code, modulePath, stateDirectory, JSON.stringify(samples)],
      { encoding: 'utf8', timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const path = join(stateDirectory, 'queue-alerts.json');
  const alert = { state: 'queue-needs-attention', openSignals: ['ready-receipt-overdue'] };
  const unavailable = { ...alert, state: 'queue-status-unavailable' };
  const fresh = { state: 'queue-status-unavailable', openSignals: [] };
  const clear = { ...fresh, state: 'queue-within-threshold' };

  assert.deepEqual(run([[10, reply(3, overdue)]]), [fresh, alert]);
  const original = readFileSync(path, 'utf8');
  assert.deepEqual(JSON.parse(original), { version: 1, openSignals: alert.openSignals });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(run([[2, null], [1, reply(0, healthy)]]), [unavailable, unavailable, unavailable]);
  assert.equal(readFileSync(path, 'utf8'), original);
  assert.deepEqual(run([[1, reply(0, healthy)], [1, reply(3, overdue)]]), [unavailable, clear, clear]);
  assert.deepEqual(run([]), [fresh]);
});

test('invalid private records and storage failure never masquerade as healthy', t => {
  const { chmodSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, renameSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const parent = mkdtempSync(join(tmpdir(), 'hedge-queue-storage-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const stateDirectory = mkdtempSync(join(parent, 'queue-'));
  const opts = { stateDirectory };
  const path = join(stateDirectory, 'queue-alerts.json');
  const state = { version: 1, openSignals: ['ready-receipt-overdue'] };
  writeFileSync(path, '{', { mode: 0o600 });
  assert.throws(() => createQueueHealthMonitor(opts), /record unavailable or invalid/);
  writeFileSync(path, JSON.stringify({ ...state, openSignals: ['invalid'] }));
  assert.throws(() => createQueueHealthMonitor(opts), /record unavailable or invalid/);
  writeFileSync(path, JSON.stringify(state));
  chmodSync(path, 0o644);
  assert.throws(() => createQueueHealthMonitor(opts), /record unavailable or invalid/);
  chmodSync(path, 0o600);
  const monitor = createQueueHealthMonitor(opts);
  renameSync(stateDirectory, join(parent, 'moved'));
  symlinkSync(join(parent, 'moved'), stateDirectory);
  assert.throws(() => createQueueHealthMonitor(opts));
  assert.throws(() => monitor.observe(1, reply(0, healthy)), /could not be saved/);
  assert.deepEqual(monitor.current(), { state: 'queue-status-unavailable', openSignals: state.openSignals });
  assert.throws(() => monitor.observe(2, reply(0, healthy)), /must reopen/);
});

test('one-shot monitor refuses overlapping polls and unsafe state without sampling', t => {
  const { closeSync, openSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { samplePrivateQueueHealth } = require('../src/queue-health-monitor.cjs');
  const directory = mkdtempSync(join(tmpdir(), 'hedge-queue-one-shot-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const healthyState = { state: healthy.state, openSignals: [] };
  assert.deepEqual(samplePrivateQueueHealth(directory, () => reply(0, healthy)), healthyState);
  const fd = openSync(directory, 'r');
  try {
    const lock = spawnSync('flock', ['-x', '-n', '3'],
      { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 1000 });
    assert.equal(lock.status, 0);
    assert.throws(() => samplePrivateQueueHealth(directory, () => assert.fail('must not sample')),
      /lock unavailable/);
    const child = spawnSync(process.execPath, [require.resolve('../scripts/postgres-queue-monitor.cjs'), directory],
      { encoding: 'utf8', timeout: 5000 });
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.equal(child.stdout, '');
    assert.deepEqual(JSON.parse(child.stderr), { state: 'queue-monitor-unavailable' });
  } finally { closeSync(fd); }
  assert.deepEqual(samplePrivateQueueHealth(directory, () => reply(0, healthy)), healthyState);
  writeFileSync(join(directory, 'queue-alerts.json'), '{', { mode: 0o600 });
  assert.throws(() => samplePrivateQueueHealth(directory, () => assert.fail('must not sample')),
    /alert record unavailable or invalid/);
});
