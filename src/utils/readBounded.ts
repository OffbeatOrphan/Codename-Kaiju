/**
 * Bounded reads of a regular file without following symlinks (`O_NOFOLLOW | O_NONBLOCK`).
 * Used for state and cached NZB files so a symlink, FIFO, or oversized file is refused cleanly.
 */
import fs from 'node:fs';

const NO_LINK_NO_WAIT = (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

const notRegular = () => Object.assign(new Error('not a regular file'), { code: 'EINVAL' });
const tooLarge = (maxBytes: number) => Object.assign(new Error(`larger than ${maxBytes} bytes`), { code: 'EFBIG' });

/** Reads a regular file synchronously without following symlinks and up to `maxBytes`. */
export function readBoundedSync(filePath: string, maxBytes: number): Buffer {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | NO_LINK_NO_WAIT);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw notRegular();
    if (stat.size > maxBytes) throw tooLarge(maxBytes);
    const chunks: Buffer[] = [];
    let total = 0;
    const step = Math.min(Math.max(stat.size, 4096), 64 * 1024);
    while (true) {
      const buf = Buffer.allocUnsafe(Math.min(step, maxBytes - total + 1));
      const got = fs.readSync(fd, buf, 0, buf.length, null);
      if (got === 0) break;
      total += got;
      if (total > maxBytes) throw tooLarge(maxBytes);
      chunks.push(buf.subarray(0, got));
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

/** Reads a regular file asynchronously without following symlinks and up to `maxBytes`. */
export async function readBoundedAsync(filePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | NO_LINK_NO_WAIT);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw notRegular();
    if (stat.size > maxBytes) throw tooLarge(maxBytes);
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(stat.size, 4096), 64 * 1024);
    while (true) {
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, maxBytes - total + 1));
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw tooLarge(maxBytes);
      chunks.push(buf.subarray(0, bytesRead));
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}
