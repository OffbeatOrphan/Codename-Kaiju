/**
 * What the Backend can do beyond the core prepare/probe/stream path. Callers
 * ask backendCapabilities() instead of assuming, so a capability is turned on
 * or off only in src/backends/.
 */

import { activeBackendId, type BackendId } from './types.js';

export interface BackendCapabilities {
  /** Can run the Play entry (play-time grab, parallel health checks, hand-off): the Play-time check's engine. */
  readonly playEntry: boolean;
  /** Serves media directly over a Unix domain socket (`/v1/stream/{fileId}`) rather than at an HTTP address. */
  readonly socketStream?: boolean;
}

export const KAIJU_CAPABILITIES: BackendCapabilities = { playEntry: true, socketStream: true };

const CAPABILITIES: Record<BackendId, BackendCapabilities> = { kaiju: KAIJU_CAPABILITIES };

/** Capabilities of the active Backend. */
export function backendCapabilities(): BackendCapabilities {
  return CAPABILITIES[activeBackendId()];
}
