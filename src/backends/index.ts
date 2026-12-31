/** The Backend Codename: Kaiju streams through: the Yamata Reactor (`kaiju`). */

import { createKaijuBackend, type KaijuBackend, type KaijuBackendOptions } from './kaiju.js';
import { activeBackendId, type Backend, type BackendId } from './types.js';

export type {
  Backend,
  BackendHealth,
  BackendId,
  BackendSource,
  BackendStatus,
  CacheClearResult,
  CacheClearScope,
  CheckedSource,
  MediaRequest,
  NzbHole,
  PrepareOptions,
  PreparedVideo,
  ReactorLane,
  SourceFailureError,
  WhoWaits,
} from './types.js';
export {
  BACKEND_ID,
  PrepareCancelledError,
  ReactorBusyError,
  activeBackendId,
  isForgottenVideo,
  isSourceFailure,
  isSourceOnlyFailure,
} from './types.js';
export { createKaijuBackend, preparedKey, resolveReactorBin } from './kaiju.js';
export type { KaijuBackend, KaijuBackendOptions, ReactorHealth, ReactorLiveNow, ReactorPrepared } from './kaiju.js';

let kaijuSingleton: KaijuBackend | null = null;

/** Shared Yamata Reactor backend instance (lazily constructed). */
export function getKaijuBackend(options?: KaijuBackendOptions): KaijuBackend {
  if (!kaijuSingleton) kaijuSingleton = createKaijuBackend(options);
  return kaijuSingleton;
}

/** Replace or clear the shared Yamata Reactor backend instance (for tests). */
export function setKaijuBackendForTests(instance: KaijuBackend | null): void {
  kaijuSingleton = instance;
}

/** Build or retrieve a Backend by id (defaults to `activeBackendId()`). */
export function createBackend(id: BackendId = activeBackendId()): Backend {
  switch (id) {
    case 'kaiju': return getKaijuBackend();
  }
}

/** The active Backend, honoring `BACKEND_ID` (defaults to the Yamata Reactor). */
export function getActiveBackend(): Backend {
  return createBackend();
}
