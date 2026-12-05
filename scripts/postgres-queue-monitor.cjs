'use strict';

const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { samplePrivateQueueHealth } = require('../src/queue-health-monitor.cjs');

const args = process.argv.slice(2);
if (args.length !== 1 || !args[0].trim()) {
  console.error('usage: postgres-queue-monitor.cjs <private-queue-state-dir>');
  process.exitCode = 2;
} else {
  try {
    const result = samplePrivateQueueHealth(args[0], () => spawnSync(process.execPath,
      [join(__dirname, 'postgres-position-worker.cjs'), 'health-signal'],
      { encoding: 'utf8', timeout: 12_000, killSignal: 'SIGKILL', maxBuffer: 4096,
        stdio: ['ignore', 'pipe', 'pipe'] }));
    console.log(JSON.stringify(result));
    process.exitCode = result.state === 'queue-within-threshold' ? 0
      : result.state === 'queue-needs-attention' ? 3 : 1;
  } catch {
    // No trusted monitor snapshot exists. Never echo paths, DB details or
    // child output, and do not emit an empty openSignals array as clearance.
    console.error(JSON.stringify({ state: 'queue-monitor-unavailable' }));
    process.exitCode = 1;
  }
}
