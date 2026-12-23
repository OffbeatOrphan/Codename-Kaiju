/** What the Yamata Reactor's program says that the rest of Codename: Kaiju hears (its CONTRACT.md, `distributor/`). */

/** A hole the program found ahead of a video that plays. `copy` is the video's file id. */
export interface DistributorNotice { type: 'hole' | 'big_hole'; copy: string; missing: number; at: number; of: number }

/** `code` is the provider's NNTP code, 0 when it gave none; left out when the program itself could not be asked. */
export interface LoginTestResult { ok: boolean; message: string; code?: number }
