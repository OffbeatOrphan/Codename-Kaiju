/** server.ts's first import: imports run in order, so every module after this one writes to a log already kept clean. */
import { installAppLog } from './appLog.js';

installAppLog();
