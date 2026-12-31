// Imported before anything of the app's, by a test file that grabs NZBs: its config folder is a temp folder of its own,
// so an NZB kept by one test file, or by an earlier run, is never found by another.
import { after } from 'node:test';
import { redirectConfigDir } from './redirect-config.ts';

const own = redirectConfigDir('ck-own-config-');
after(() => own.restore());
