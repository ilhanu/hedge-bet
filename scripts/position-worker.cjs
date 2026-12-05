'use strict';

const { openLinkedPositionStore, MAX_EVIDENCE_BYTES } = require('../src/position-store.cjs');
const { readPrivateJson } = require('../src/private-json-file.cjs');

const [command, directory, ...args] = process.argv.slice(2);
const argCounts = new Map([
  ['health', 0], ['drain', 1], ['enqueue', 2], ['retry-exhausted', 3],
  ['indexer-cursor', 2], ['indexer-ingest', 4],
]);
if (!directory || argCounts.get(command) !== args.length) {
  throw new Error('usage: position-worker.cjs health <status-dir> | drain <status-dir> <intent-dir> | enqueue <status-dir> <intent-dir> <private-evidence.json> | retry-exhausted <status-dir> <intent-dir> <private-evidence.json> <original-digest> | indexer-cursor <status-dir> <source> <genesis> | indexer-ingest <status-dir> <intent-dir> <source> <genesis> <private-page.json>');
}

const readOnly = command === 'health' || command === 'indexer-cursor';
const store = openLinkedPositionStore(directory, { intentDirectory: readOnly ? undefined : args[0], readOnly });
const report = (result, ...ok) => {
  console.log(JSON.stringify(result));
  if (!ok.includes(result.state)) process.exitCode = 1;
};
try {
  if (command === 'health') {
    console.log(JSON.stringify(store.queueHealth()));
  } else if (command === 'indexer-cursor') {
    report(store.indexerCursor({ source: args[0], genesis: args[1] }), 'cursor');
  } else if (command === 'indexer-ingest') {
    report(store.ingestIndexerPage({ source: args[1], genesis: args[2] }, readPrivateJson(args[3], MAX_EVIDENCE_BYTES)), 'indexed');
  } else if (command === 'enqueue' || command === 'retry-exhausted') {
    const evidence = readPrivateJson(args[1], MAX_EVIDENCE_BYTES);
    report(command === 'enqueue' ? store.enqueue(evidence) : store.retryExhausted(args[2], evidence),
      'queued', 'already-queued');
  } else {
    // One bounded batch; a service manager can invoke this again.
    for (let i = 0; i < 64; i++) {
      const result = store.drainOne();
      if (result.state === 'idle') break;
      console.log(JSON.stringify(result));
    }
  }
} finally { store.close(); }
