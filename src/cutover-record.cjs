'use strict';

const { closeSync, constants, fstatSync, fsyncSync, openSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { readPrivateJson } = require('./private-json-file.cjs');

const phases = ['staged', 'postgres-starting', 'postgres-active'];

function event(binding, phase) {
  const { attemptId, baselineSha256 } = binding;
  if (typeof attemptId !== 'string' || !/^[a-f0-9]{32}$/.test(attemptId) ||
      typeof baselineSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(baselineSha256) ||
      !phases.includes(phase)) throw new Error('invalid cutover binding or phase');
  return { version: 1, attemptId, baselineSha256, phase };
}

function withDirectory(directory, fn) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (stat.uid !== process.getuid() || (stat.mode & 0o077))
      throw new Error('expected private cutover directory');
    return fn(fd, '/proc/self/fd/' + fd);
  } finally { closeSync(fd); }
}

function inspect(path, binding) {
  const present = phases.map(phase => {
    const expected = event(binding, phase);
    try { return isDeepStrictEqual(readPrivateJson(join(path, phase + '.json'), 512), expected); }
    catch (error) { return error.code === 'ENOENT' ? null : false; }
  });
  const sequence = present.map(value => value === true ? '1' : value === null ? '0' : '?').join('');
  return {
    '000': 'missing',
    '100': 'staged',
    '110': 'postgres-starting',
    '111': 'postgres-active',
  }[sequence] ?? 'unknown';
}

// This is evidence for an operator with both writers stopped, not a worker
// lease, a cutover command, or permission to resume SQLite.
function assessCutoverRollback(directory, binding, stateMatches) {
  event(binding, 'staged');
  let phase;
  try { phase = withDirectory(directory, (_fd, path) => inspect(path, binding)); }
  catch { phase = 'unknown'; }
  return {
    phase,
    disposition: phase === 'staged' && stateMatches === true
      ? 'review-offline-preconditions' : 'reconciliation-required',
  };
}

// Offline rehearsal only. The caller must independently stop both writers
// and supply a digest of the same captured stores, including the inbox sequence.
// Repeated observations detect some races; they do not fence either writer.
async function reviewRestoredCutover(directory, binding, { readBaselineDigest, verifyRestoredProofs }) {
  const pinned = event(binding, 'staged');
  const inspectRecord = () => assessCutoverRollback(directory, pinned, true);
  const reconcile = (phase, reason) => ({ phase, disposition: 'reconciliation-required', reason });
  const initial = inspectRecord();
  if (initial.phase !== 'staged') return reconcile(initial.phase, 'cutover-record-not-staged');

  let reason;
  try {
    if (await readBaselineDigest() !== pinned.baselineSha256) {
      reason = 'restored-baseline-mismatch';
    } else if ((await verifyRestoredProofs())?.state !== 'restore-proof-verified') {
      reason = 'restored-proof-not-verified';
    } else if (await readBaselineDigest() !== pinned.baselineSha256) {
      reason = 'restored-baseline-mismatch';
    }
  } catch {
    reason = 'restored-evidence-unavailable';
  }
  const last = inspectRecord();
  if (last.phase !== 'staged') return reconcile(last.phase, 'cutover-record-not-staged');
  return reason ? reconcile(last.phase, reason) : last;
}

function recordCutoverPhase(directory, binding, phase) {
  const row = event(binding, phase);
  const predecessor = ['missing', ...phases][phases.indexOf(phase)];
  withDirectory(directory, (directoryFd, path) => {
    if (inspect(path, binding) !== predecessor) throw new Error('unexpected cutover phase');
    let fd;
    try {
      fd = openSync(join(path, phase + '.json'), constants.O_WRONLY | constants.O_NOFOLLOW |
        constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new Error('cutover marker already exists; inspect the original record', { cause: error });
      }
      throw error;
    }
    try {
      writeFileSync(fd, JSON.stringify(row) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    fsyncSync(directoryFd);
  });
}

module.exports = { assessCutoverRollback, recordCutoverPhase, reviewRestoredCutover };
