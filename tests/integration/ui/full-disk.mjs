// A disk that fills up, for the real server (loaded through NODE_OPTIONS): while the file named by KAIJU_TEST_FULL_DISK
// exists, a file written whole gets half of its bytes, then the error a full disk gives.
import fs from 'node:fs';

const write = fs.writeFileSync;
fs.writeFileSync = (file, data, options) => {
  if (!fs.existsSync(process.env.KAIJU_TEST_FULL_DISK)) return write(file, data, options);
  write(file, data.slice(0, data.length / 2), options);
  throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -28, syscall: 'write' });
};
