'use strict';

const { closeSync, constants, fstatSync, openSync, readSync } = require('node:fs');

function readPrivateJson(source, maxBytes) {
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) || file.size > maxBytes)
      throw new Error('expected bounded private evidence file');
    const data = Buffer.alloc(file.size + 1);
    let read = 0;
    while (read < data.length) {
      const n = readSync(fd, data, read, data.length - read, null);
      if (!n) break;
      read += n;
    }
    if (read !== file.size) throw new Error('private evidence size changed during read');
    return JSON.parse(data.subarray(0, read).toString('utf8'));
  } finally { closeSync(fd); }
}

module.exports = { readPrivateJson };
