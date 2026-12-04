'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function appendEvent(file, kind, payload, id = crypto.randomUUID()) {
  const row = { schema: 1, id, kind, recordedAt: new Date().toISOString(), payload };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile() || (fs.fstatSync(fd).mode & 0o077)) throw new Error('Journal must be a private regular file (0600)');
    fs.writeFileSync(fd, JSON.stringify(row) + '\n');
  } finally { fs.closeSync(fd); }
  return row.id;
}
function readJournal(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
}
module.exports = { appendEvent, readJournal };
