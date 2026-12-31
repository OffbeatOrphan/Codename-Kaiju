/**
 * A file of the config folder saved whole or not at all: the text is written to a file beside it, which then takes its
 * name. A write that fails (a full disk, a read-only folder) throws and leaves the old file as it was.
 *
 * The file beside it is per process: the unit test files run in parallel processes on one config folder, and a shared
 * name let one process rename another's away (ENOENT).
 * The save keeps the owner of the file it replaces — or, when creating a new file, its parent folder's owner — so a
 * container run as root never leaves a root-owned 0o600 file inside a user-owned bind-mounted config folder. The
 * written file always gets `mode` (default 0o600), tightening looser existing files on overwrite.
 */

import fs from 'fs';
import path from 'path';

export function replaceFile(file: string, text: string | Buffer, mode = 0o600): void {
  const part = `${file}.${process.pid}.tmp`;
  let owner: fs.Stats | undefined;
  try { owner = fs.statSync(file); } catch {
    try { owner = fs.statSync(path.dirname(file)); } catch { /* folder not stat-able */ }
  }
  try {
    fs.rmSync(part, { force: true }); // one left by a process that ended halfway keeps its own permissions otherwise
    fs.writeFileSync(part, text, { encoding: 'utf-8', mode });
    if (owner) keepOwner(file, owner, part);
    fs.renameSync(part, file);
  } catch (error) {
    try { fs.unlinkSync(part); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/** replaceFile for a large file: the same, without holding up the app while the disk works. */
export async function replaceFileAsync(file: string, data: string | Buffer, mode = 0o600): Promise<void> {
  const part = `${file}.${process.pid}.tmp`;
  const owner = await fs.promises.stat(file).catch(() => fs.promises.stat(path.dirname(file))).catch(() => undefined);
  try {
    await fs.promises.rm(part, { force: true });
    await fs.promises.writeFile(part, data, { encoding: 'utf-8', mode });
    if (owner) keepOwner(file, owner, part);
    await fs.promises.rename(part, file);
  } catch (error) {
    await fs.promises.unlink(part).catch(() => { /* best-effort cleanup */ });
    throw error;
  }
}

/** Gives `part` the uid/gid of the file it replaces (or its parent folder), when they differ. Never throws. */
export function keepOwner(file: string, owner: fs.Stats, part: string): void {
  try {
    const made = fs.statSync(part);
    if (owner.uid !== made.uid || owner.gid !== made.gid) fs.chownSync(part, owner.uid, owner.gid);
  } catch (error) {
    console.warn(`⚠️ ${file} saved, but could not keep its owner ${owner.uid}:${owner.gid}:`, (error as Error).message);
  }
}
