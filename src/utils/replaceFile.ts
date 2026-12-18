/**
 * A file of the config folder saved whole or not at all: the text is written to a file beside it, which then takes its
 * name. A write that fails (a full disk, a read-only folder) throws and leaves the old file as it was.
 *
 * The file beside it is per process: the unit test files run in parallel processes on one config folder, and a shared
 * name let one process rename another's away (ENOENT).
 * The save keeps the owner and permissions of the file it replaces: otherwise a container run as root would leave the
 * file root-owned, and its user could no longer write it. A new file gets `mode`, or what the process gives one.
 */

import fs from 'fs';

export function replaceFile(file: string, text: string, mode = 0o666): void {
  const part = `${file}.${process.pid}.tmp`;
  let old: fs.Stats | undefined;
  try { old = fs.statSync(file); } catch { /* no file there yet */ }
  try {
    fs.rmSync(part, { force: true }); // one left by a process that ended halfway keeps its own permissions otherwise
    fs.writeFileSync(part, text, { encoding: 'utf-8', mode: old ? old.mode & 0o777 : mode });
    if (old) keepOwner(file, old, part);
    fs.renameSync(part, file);
  } catch (error) {
    try { fs.unlinkSync(part); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/** Gives `part` the uid/gid of the file it replaces, when they differ. Never throws. */
function keepOwner(file: string, old: fs.Stats, part: string): void {
  try {
    const made = fs.statSync(part);
    if (old.uid !== made.uid || old.gid !== made.gid) fs.chownSync(part, old.uid, old.gid);
  } catch (error) {
    console.warn(`⚠️ ${file} saved, but could not keep its owner ${old.uid}:${old.gid}:`, (error as Error).message);
  }
}
