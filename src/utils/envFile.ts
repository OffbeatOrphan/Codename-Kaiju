/**
 * The .env file in the folder Codename: Kaiju starts in, loaded by Node itself: server.ts's very first import, before
 * the log that keeps its keys out (./appLogFirst.ts). A value the environment already sets is kept. Without a .env
 * nothing is said; one that can't be read is said in one line, and Codename: Kaiju starts all the same.
 */
try {
  process.loadEnvFile();
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
    console.warn(`⚠️  The .env file couldn't be read, so none of its values are used: ${(err as Error).message}`);
  }
}
