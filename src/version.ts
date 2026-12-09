/**
 * Codename: Kaiju's Version, from one place: the number the image was built with, when there is one (the
 * Dockerfile keeps its VERSION build argument as CODENAME_KAIJU_VERSION; a Test Version's is X.Y.Z-test.N), else the
 * package's number (development and tests). The User-Agent, the add-on manifest and the server's version answers read
 * it here; no other code reads the package file's version.
 */
import { createRequire } from 'module';

const { version: packageVersion } = createRequire(import.meta.url)('../package.json') as { version: string };

/** The number Codename: Kaiju says it is, read once at startup. */
export const CODENAME_KAIJU_VERSION: string = process.env.CODENAME_KAIJU_VERSION?.trim() || packageVersion;
