/**
 * Play-time check.
 *
 * The health check runs when a Source is about to be played, never before the
 * stream list is sent (the list-time Smart and Fixed checks were deleted):
 * the list goes out at once, unchecked, with the Play entry on top.
 * It is the Play entry's engine; a list entry is checked when it is clicked
 * (`prepareStream`). Codename: Kaiju never hands the Backend an
 * Unchecked Source: a Source this check did not find healthy is not handed over.
 */

import { appProvider, config as globalConfig } from '../config/index.js';
import { userAgent } from '../userAgent.js';
import { performHealthCheck } from '../health/healthCheckPipeline.js';
import { connectionPeak, type NntpConnectionPool } from '../health/nntpConnection.js';
import type { HealthCheckResult } from '../health/types.js';
import type { UsenetProvider } from '../types.js';
import { logStep, devSwitchOn } from '../utils/stepTiming.js';
import { sourceFailure } from '../backends/types.js';
import { distributor } from '../distributor/index.js';
import { checkWithGate, type GateCopy } from './gate.js';

/** The health-check providers switched on: the only ones a Play-time check asks. While the Distributor is in use, its door
 *  alone: it serves Codename: Kaiju's one provider, so a backup would ask the same place again. */
export function enabledHealthCheckProviders(): UsenetProvider[] {
  const providers = globalConfig.healthChecks?.providers ?? [];
  if (!distributor.inUse()) return providers.filter(p => p.enabled);
  const served = appProvider(providers);
  return served ? [distributor.ownDoor(served)] : [];
}

/** The Source to check. */
export interface SourceToCheck {
  nzbUrl: string;
  title?: string;
  indexerName?: string;
  /** Proxy exit IP hash from search time, checked when grabbing the NZB. */
  searchExitIp?: string;
  /** The episode selector AltMount is sent: the check samples the file it picks. */
  episodePattern?: string;
  /** A whole-season pack and its episodes: the gate asks more of its pieces. */
  isSeasonPack?: boolean;
  episodesInSeason?: number;
}

/** True for a result the Backend may be handed (the statuses the health check calls healthy). */
export function isHealthy(result: HealthCheckResult): boolean {
  return result.status === 'verified' || result.status === 'verified_stored' || result.status === 'verified_archive';
}

/**
 * Check one Source before it is played: the health check with the pass rule
 * (archive inspection always on). No setting turns it off; with no
 * enabled health-check provider nothing can be checked, so the answer is an
 * error and the Source is not played.
 * `pool`: share NNTP connections across the checks of one Play entry press. A check whose pool was stopped (its Walk
 * ended, or its checks were stopped for an Unscramble retry) answered nothing: it writes no
 * play_check line.
 */
export async function checkSource(source: SourceToCheck, pool?: NntpConnectionPool): Promise<HealthCheckResult> {
  const t0 = Date.now();
  const peak = connectionPeak();
  const providers = enabledHealthCheckProviders();
  let result: HealthCheckResult;
  try {
    result = providers.length === 0
      ? { status: 'error', message: 'No health-check provider: a Source is checked before it is played', playable: false }
      : await performHealthCheck(
        source.nzbUrl, providers, userAgent(),
        { archiveInspection: true, sampleCount: 3, episodePattern: source.episodePattern, releaseName: source.title },
        pool, source.indexerName, source.searchExitIp,
      );
  } catch (err) {
    peak.close();
    throw err;
  }
  // With the dev switch on, the line names the video file inside the NZB (`video`, Search Flow's extra proof).
  const video = devSwitchOn() && result.videoName ? { video: result.videoName } : {};
  // With it on, the most health-check connections held at once while this check ran, every check's counted, and the cap
  // (`conns`, `conns_cap`), so the log shows the largest per play.
  const { peak: conns, cap: conns_cap } = peak.close();
  const peaks = devSwitchOn() ? { conns, conns_cap } : {};
  if (!pool?.stopped) logStep({ step: 'play_check', source: source.indexerName, title: source.title, ok: isHealthy(result), status: result.status, ...video, ...peaks, ms: Date.now() - t0 });
  return result;
}

/** The Source failure of a check that blocked: the mark's reason, for one episode when the check says so. */
export function blockedFailure(result: HealthCheckResult): ReturnType<typeof sourceFailure> {
  // A pack blocked on its wanted episode is dead for that episode only.
  return sourceFailure(`Play-time check: ${result.message}`, false, result.episodeOnly === true);
}

/** A clicked Source's check blocked this indexer's NZB alone: its Release's other Sources may still play. Not a
 *  Source failure (isSourceFailure): that would mark the whole Release dead. `failure` is the Source's own. */
export class SourceOnlyError extends Error {
  constructor(readonly failure: ReturnType<typeof sourceFailure>) { super(failure.message); this.name = 'SourceOnlyError'; }
}

/**
 * Check a Source the player clicked, right before it is handed to the Backend.
 * Returns when it is healthy. Throws a Source failure (it is marked dead) when the
 * check blocks it, a SourceOnlyError when only this indexer's NZB is at fault (its caller marks that Source alone), and a plain error (not dead) when the check could not
 * answer, for example the indexer or the news server did not.
 * While the Distributor is in use the gate checks it beside (gate.ts): its copy is returned, to prepare.
 */
export async function requireHealthySource(source: SourceToCheck, logPrefix = ''): Promise<GateCopy | undefined> {
  const { result, gate, dead } = await checkWithGate(source, () => checkSource(source));
  if (isHealthy(result)) {
    console.log(`${logPrefix}✅ Play-time check: healthy (${result.message})`);
    return gate;
  }
  console.log(`${logPrefix}❌ Play-time check: ${result.status} (${result.message}) — not handed to the Backend`);
  if (dead) throw dead;
  if (result.status === 'blocked') throw result.sourceOnly ? new SourceOnlyError(blockedFailure(result)) : blockedFailure(result);
  throw new Error(`Play-time check could not check the Source: ${result.message}`);
}
