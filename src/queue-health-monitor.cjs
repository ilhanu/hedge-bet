'use strict';

const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { closeSync, constants, fstatSync, fsyncSync, openSync, renameSync, unlinkSync,
  writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { readPrivateJson } = require('./private-json-file.cjs');

const signalNames = ['queue-full', 'ready-receipt-overdue', 'ready-age-unknown'];
const stateName = 'queue-alerts.json';

function withPrivateDirectory(directory, fn) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (stat.uid !== process.getuid() || (stat.mode & 0o077))
      throw new Error('expected private queue monitor directory');
    return fn('/proc/self/fd/' + fd, fd);
  } finally { closeSync(fd); }
}

function readAlerts(directory) {
  return withPrivateDirectory(directory, path => {
    let record;
    try { record = readPrivateJson(join(path, stateName), 512); }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new Error('queue alert record unavailable or invalid', { cause: error });
    }
    const signals = record?.openSignals;
    if (!Array.isArray(signals) || !isDeepStrictEqual(record,
      { version: 1, openSignals: signalNames.filter(signal => signals.includes(signal)) }))
      throw new Error('queue alert record unavailable or invalid');
    return signals;
  });
}

function persistAlerts(directory, signals) {
  withPrivateDirectory(directory, (path, directoryFd) => {
    const temp = join(path, '.queue-alerts-' + randomUUID());
    const fd = openSync(temp, constants.O_WRONLY | constants.O_NOFOLLOW |
      constants.O_CREAT | constants.O_EXCL, 0o600);
    let renamed = false;
    try {
      try {
        writeFileSync(fd, JSON.stringify({ version: 1, openSignals: signals }) + '\n');
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, join(path, stateName));
      renamed = true;
      fsyncSync(directoryFd);
    } finally { if (!renamed) unlinkSync(temp); }
  });
}

const count = n => Number.isSafeInteger(n) && n >= 0;

function readSignals(result) {
  if (!result || result.error || result.signal !== null ||
      ![0, 3].includes(result.status) || result.stderr !== '' ||
      typeof result.stdout !== 'string' || result.stdout.length > 4096) return null;
  let sample;
  try { sample = JSON.parse(result.stdout); } catch { return null; }
  if (!sample || typeof sample !== 'object') return null;
  const { state, signals, capacity, ready, deferred, readyAgeUnknown,
    oldestReadyAgeMs, stalledAfterMs } = sample;
  if (![ready, deferred, readyAgeUnknown].every(count) || readyAgeUnknown > ready ||
      !count(capacity) || capacity === 0 || !count(stalledAfterMs) || stalledAfterMs === 0 ||
      (ready > readyAgeUnknown ? !count(oldestReadyAgeMs) : oldestReadyAgeMs !== null)) return null;

  const expected = [];
  if (ready + deferred >= capacity) expected.push('queue-full');
  if (oldestReadyAgeMs !== null && oldestReadyAgeMs >= stalledAfterMs) expected.push('ready-receipt-overdue');
  if (readyAgeUnknown > 0) expected.push('ready-age-unknown');
  if (result.status !== (expected.length ? 3 : 0) ||
      state !== (expected.length ? 'queue-needs-attention' : 'queue-within-threshold') ||
      !Array.isArray(signals) || signals.length !== expected.length ||
      expected.some((signal, i) => signal !== signals[i])) return null;
  return expected;
}

// One instance per queue; at most one live writer per private state directory.
// Poll IDs are scoped to this instance. Restored alerts do not imply a fresh sample.
function createQueueHealthMonitor({ stateDirectory } = {}) {
  let lastPollId = 0;
  let state = 'queue-status-unavailable';
  let openSignals = stateDirectory === undefined ? [] : readAlerts(stateDirectory);
  let writeFailed = false;
  const current = () => ({ state, openSignals: [...openSignals] });
  return {
    current,
    observe(pollId, result) {
      if (writeFailed) throw new Error('queue monitor must reopen its alert record');
      if (!Number.isSafeInteger(pollId) || pollId < 1) throw new RangeError('invalid queue poll id');
      if (pollId > lastPollId) {
        const signals = readSignals(result);
        if (signals === null) {
          state = 'queue-status-unavailable';
        } else {
          if (stateDirectory !== undefined && !isDeepStrictEqual(openSignals, signals)) {
            try { persistAlerts(stateDirectory, signals); }
            catch (error) {
              writeFailed = true;
              state = 'queue-status-unavailable';
              throw new Error('queue alert record could not be saved', { cause: error });
            }
          }
          openSignals = signals;
          state = signals.length ? 'queue-needs-attention' : 'queue-within-threshold';
        }
        lastPollId = pollId;
      }
      return current();
    },
  };
}

// All one-shot invocations lock the same directory inode, including aliases.
// Keep the lock across restoring, sampling and persisting. flock uses the
// inherited open file description, so the lock lasts until our fd closes.
function samplePrivateQueueHealth(stateDirectory, sample) {
  return withPrivateDirectory(stateDirectory, (path, fd) => {
    const lock = spawnSync('flock', ['-x', '-n', '3'],
      { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 1000, killSignal: 'SIGKILL' });
    if (lock.error || lock.signal || lock.status !== 0)
      throw new Error('queue monitor lock unavailable');
    const monitor = createQueueHealthMonitor({ stateDirectory: path + '/.' });
    return monitor.observe(1, sample());
  });
}

module.exports = { createQueueHealthMonitor, samplePrivateQueueHealth };
