// The server's clocks moved on, for the real server (loaded through NODE_OPTIONS): the file KAIJU_TEST_CLOCK names holds
// by how many milliseconds, so a suite waits out a minute or a month at once. Read again at most every 10 ms.
import fs from 'node:fs';

const now = Date.now, since = Performance.prototype.now;
let by = 0, read = -Infinity;
const ahead = () => {
  const at = since.call(performance);
  if (at - read > 10) {
    read = at;
    try { by = Number(fs.readFileSync(process.env.KAIJU_TEST_CLOCK, 'utf8')) || 0; } catch { /* not moved */ }
  }
  return by;
};
Date.now = () => now() + ahead();
Performance.prototype.now = function () { return since.call(this) + ahead(); };
