/**
 * The Distributor as the rest of Codename: Kaiju sees it (distributor/README.md): the Go program in this container
 * that AltMount and Codename: Kaiju's own checks reach the Usenet provider through, and whose gate checks a copy's pieces.
 */

import type { UsenetProvider } from '../types.js';

/** A copy to check, its pieces as Message-IDs without angle brackets (nzbCleanup's answer). */
export interface CopyToCheck {
  /** Codename: Kaiju's own name for this copy, one per NZB uploaded. */
  id: string;
  pieces: string[];
  /** Pieces listed past a file's end: the Distributor never vouches for them. */
  extras?: string[];
  /** The first pieces of every volume or file, handed to AltMount as real bytes. */
  firstPieces?: string[];
  /** Episodes of a whole-season pack. */
  episodes?: number;
}

/** How a check ends short of its gate. `bad`: the provider does not have a piece, the copy is dead; `slow` and
 *  `incomplete`: it gives way and is not dead; `stopped`: the caller stopped it, or the Distributor went down. */
export type ShortOf = 'bad' | 'slow' | 'incomplete' | 'stopped';

export type CheckVerdict = { ok: true; yes: number; ms: number } | { ok: false; why: ShortOf; reason: string; yes: number; ms: number };

/** A copy's check under way. Neither promise ever rejects. */
export interface CopyCheck {
  id: string;
  /** Settles when enough pieces are there to hand the copy to AltMount, or the check ended before. */
  send: Promise<CheckVerdict>;
  /** Settles when the gate may open (every asked piece and every first piece there), or the check ended before. */
  gate: Promise<CheckVerdict>;
  /** Stop checking. The copy stays registered until `forget`. */
  stop(): void;
}

/** How AltMount's asks for a copy's pieces went while the copy did not play (GET /v1/copies/{id}). */
export interface CopyAnswers {
  /** It was left without an answer for a piece: what it made of the copy may be wrong. */
  unanswered: boolean;
  /** An answer came after its attempt had ended. It asks again itself, but may give up. */
  late: boolean;
  /** The provider does not have one of the copy's own pieces. */
  missing: boolean;
}

export interface DistributorNotice { type: 'hole' | 'big_hole'; copy: string; missing: number; at: number; of: number }

/** What the Distributor says of itself (GET /v1/health): `loginError` is the provider's last refusal of the login. */
export interface DistributorHealth { configured: boolean; open: number; loginError: string }

/** `code` is the provider's NNTP code, 0 when it gave none; left out when the program itself could not be asked. */
export interface LoginTestResult { ok: boolean; message: string; code?: number }

export interface Distributor {
  /** True when every film goes through it: the program is in this image and Codename: Kaiju owns its AltMount. */
  inUse(): boolean;
  /** Start it and keep it running: started again when it stops, its config sent again. Never throws. */
  start(): void;
  /** Stop it (Codename: Kaiju is closing). */
  stop(): Promise<void>;
  /** The provider, plan or numbers changed: send them. Resolves to the error in words, or ''. */
  configure(): Promise<string>;
  check(copy: CopyToCheck): CopyCheck;
  /** Try a provider's login, saved or not, inside the plan. Never rejects; `message` in plain words when not ok.
   *  `verifyTlsCertificates`: as the form has it, the saved setting when left out. */
  loginTest(p: UsenetProvider & { verifyTlsCertificates?: boolean }): Promise<LoginTestResult>;
  /** Null while it is not up. */
  health(): Promise<DistributorHealth | null>;
  /** Increments each time the child stops: lets callers tell a fast restart happened even when `health()` is up again. */
  generation?(): number;
  /** From now on AltMount is told this copy is not there: it gives up at once. Like `playing`, it holds across a
   *  restart of the program, until `forget`. */
  refuse(id: string): Promise<void>;
  playing(id: string, playing: boolean): Promise<void>;
  forget(id: string): Promise<void>;
  /** How AltMount's asks for the copy's pieces went; null when the program cannot say. Never rejects. */
  answers(id: string): Promise<CopyAnswers | null>;
  /** The login and address AltMount is given instead of the provider's; null until `configure` worked once (the program
   *  says how many connections). */
  altmountDoor(): { host: string; port: number; username: string; password: string; connections: number } | null;
  /** The provider Codename: Kaiju's own health checks use: the Distributor's own door, with the real provider's name and id. */
  ownDoor(real: UsenetProvider): UsenetProvider;
  onNotice(listener: (n: DistributorNotice) => void): () => void;
}
