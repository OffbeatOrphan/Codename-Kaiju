/**
 * Stream Builder
 *
 * Converts processed search results into Stremio Stream objects.
 * Handles URL construction for every kind of result:
 *   - Indexer results (play URL to the stream handler, with Regeneration groups)
 *
 * Also handles Regeneration group creation and the binge tag.
 */

import crypto from 'crypto';
import { config } from '../config/index.js';
import { parseQuality, parseCodec, parseSource, parseVisualTag, parseAudioTag, parseReleaseGroup, parseCleanTitle, parseYear, parseEdition, parseLanguage, resolutionToDisplay, formatBytes, formatAge, formatBitrate, parseDurationAttr, buildStreamFilename } from '../parsers/metadataParsers.js';
import type { Stream } from '../types.js';
import { requestContext } from '../requestContext.js';
import { createRegenerationGroup, linkRefsOf, regenerationGroupCount, isPlayEntryActive, type RegenerationCandidate } from '../play/index.js';
import { releaseSourcesOf } from './kaijuSearch.js';
import { timeStepSync } from '../utils/stepTiming.js';
import { encodeTileEnvelope, toContentType } from '../play/redirectHelpers.js';
import { episodeForTile, type PlayContext } from '../play/playContext.js';
import { buildStreamDisplay } from './streamDisplay.js';
import { NEVER_PLAYS_PATH } from './playerPaths.js';
import { getSelfUrl } from '../utils/selfUrl.js';
import { configuredBaseUrl } from '../utils/urlHelpers.js';
import { releasePostedAt } from '../utils/uploadDate.js';

// The Play entry: the Play-time check's way in.
const PLAY_ENTRY_PATH = 'play-entry';

/**
 * The Play entry's name chip and detail text. The entry is found by its
 * address (PLAY_ENTRY_PATH), not this name.
 */
function playEntryDisplay(): { name: string; title: string } {
  return { name: 'Pulse Hunt', title: 'Codename: Kaiju plays the first Source with a pulse' };
}

/** The one entry of a list whose every copy the Biome's answers say never to play: it says so, so that the list does not
 *  look like a failed search. Pressed, it shows the "Stream Unavailable" video. No binge tag: auto-play never goes to it. */
export function neverPlaysEntry(leftOut: number, biomeName: string | undefined): Stream {
  const answers = biomeName ? `your answers for ${biomeName}` : 'your answers';
  return {
    name: 'Nothing to play',
    title: `${leftOut} ${leftOut === 1 ? 'Source' : 'Sources'} found, but ${answers} say never to play ${leftOut === 1 ? 'it' : 'any of them'}. You can change them under Biomes in Codename: Kaiju.`,
    url: `${getBaseUrl()}${getPathPrefix()}/${requestContext.getStore()?.manifestKey || ''}/play/stream/${NEVER_PLAYS_PATH}`,
    behaviorHints: { notWebReady: false },
  };
}

/** Resolve the base URL for stream/proxy URLs — uses the request's origin when available,
 *  falls back to the configured base URL (BASE_URL or the Install page's) or loopback (127.0.0.1) for background tasks (health checks). */
function getBaseUrl(): string {
  return requestContext.getStore()?.baseUrl || configuredBaseUrl() || getSelfUrl(1337);
}

/** Get the path prefix for manifest-key routes (empty for legacy root, '/stremio' for prefixed path). */
function getPathPrefix(): string {
  return requestContext.getStore()?.pathPrefix || '';
}

export interface StreamBuildContext {
  allResults: any[];
  /** What a play of this list is for: stored on the Regeneration group, and its episode packed into each
   *  entry's tile envelope for when the group is gone. */
  play: PlayContext;
  now: number;
  runtime?: number;
}

export interface StreamBuildOutput {
  streams: Stream[];
  regenerationGroupId?: string;
  regenerationCandidates?: RegenerationCandidate[];
}

/**
 * The Regeneration group's candidates of a filtered, sorted list (every result goes through the Backend), in list order.
 * Also the late Sources', made the same way.
 */
export function candidatesOf(allResults: any[]): RegenerationCandidate[] {
  return allResults
    .map(r => {
      // A Release's Sources on every indexer, for the Walk's NZB choice and its dead marks.
      const sources = releaseSourcesOf(r);
      const postedAt = releasePostedAt(r);
      return {
        nzbUrl: r.link, title: r.title, indexerName: r.indexerName, size: r.size, isSeasonPack: r.isSeasonPack || false,
        ...(r.estimatedEpisodeSize ? { episodeSize: r.estimatedEpisodeSize } : {}),
        ...(r._deprioritized ? { listedLast: true } : {}),
        flow: r.flow, flowWhy: r.flowWhy, proof: r.proof,
        ...(r.nameCheck === 'unsure' ? { nameCheck: 'unsure' as const } : {}),
        ...(sources ? { sources } : {}),
        ...(r.foundBy?.length ? { foundBy: [...r.foundBy] } : {}),
        ...(r.indexerLanguages?.length ? { indexerLanguages: [...r.indexerLanguages] } : {}),
        ...(r.indexerSubtitles?.length ? { indexerSubtitles: [...r.indexerSubtitles] } : {}),
        ...(postedAt !== undefined ? { postedAt } : {}),
      };
    });
}

/** The mark on the list entry of an odd name the name lookup left unsure: it may be another title. The chosen
 *  mark, the top line of the entry in every style. */
export const NAME_MARK = 'CAUTION: Possible Imposter Title';

/** Auto-play, always on: Stremio plays the next episode by itself from an entry with the same binge tag. */
const BINGE_GROUP = 'codename-kaiju';

/**
 * Build Stremio Stream objects from processed search results.
 */
export function buildStreams(ctx: StreamBuildContext): StreamBuildOutput {
  const { allResults, play, now, runtime } = ctx;
  const { type, season, episode, sessionKey } = play;
  // Normalize once and pack into every NZB tile envelope so the stream handler
  // can resolve the Backend category (Movies vs TV) even when no in-memory
  // Regeneration group exists (the Play entry off, evicted, or post-restart).
  const ty = toContentType(type);
  const streamManifestKey = requestContext.getStore()?.manifestKey || '';

  // Create the Regeneration group (the next NZB on failure)
  let regenerationGroupId: string | undefined;
  let regenerationCandidates: RegenerationCandidate[] | undefined;
  if (isPlayEntryActive() && allResults.length > 0) {
    regenerationGroupId = crypto.randomUUID().slice(0, 12);

    regenerationCandidates = candidatesOf(allResults);

    // One step line: the group write saves every live group to disk, so it grows with the groups held.
    const group = regenerationCandidates;
    timeStepSync({ step: 'regeneration_group', candidates: group.length }, () => createRegenerationGroup(regenerationGroupId!, group, play, config.survey === true),
      () => ({ groups: regenerationGroupCount() }));
    console.log(`🔄 Created Regeneration group ${regenerationGroupId} with ${regenerationCandidates.length} candidates`);
  }

  const streams: Stream[] = [];
  const refs = linkRefsOf(allResults.map(r => ({ nzbUrl: r.link, title: r.title, indexerName: r.indexerName })));

  for (const [at, result] of allResults.entries()) {
    const resolution = parseQuality(result.title);
    const resolutionDisplay = resolutionToDisplay(resolution);
    const quality = parseSource(result.title);
    const parsedCleanTitle = parseCleanTitle(result.title);
    const year = type === 'movie' ? parseYear(result.title) : undefined;
    const cleanTitle = year ? `${parsedCleanTitle} (${year})` : parsedCleanTitle;
    const streamFilename = buildStreamFilename(result.title, type, season, episode);
    const encode = parseCodec(result.title);
    const visualTag = parseVisualTag(result.title);
    const audioTag = parseAudioTag(result.title);
    const size = formatBytes(result.size);
    const releaseGroup = parseReleaseGroup(result.title);
    const edition = parseEdition(result.title);
    const language = parseLanguage(result.title);
    const indexer = result.indexerName;

    // Calculate age from pubDate
    const age = formatAge(result.pubDate, now);

    // Calculate bitrate from size + duration (a Newznab runtime attribute, or the title's runtime)
    let durationSec: number | undefined = result.duration;
    if (!durationSec) {
      // Non-standard Newznab attributes — most indexers don't send these, but some may
      const runtimeAttr = result.attributes?.runtime || result.attributes?.duration;
      if (runtimeAttr) durationSec = parseDurationAttr(String(runtimeAttr));
    }
    if (!durationSec && runtime) {
      durationSec = runtime;
    }
    const bitrateSize = result.estimatedEpisodeSize ?? result.size;
    const bitrate = durationSec ? formatBitrate(bitrateSize, durationSec) : '';

    // Build display size string
    const displaySize = result.isSeasonPack && result.estimatedEpisodeSize
      ? `${formatBytes(result.estimatedEpisodeSize)}/ep (${size} pack)`
      : result.isSeasonPack
        ? `${size} (season pack)`
        : size;

    // Build stream name and title from display config (or legacy hardcoded format)
    const { name: streamName, title: streamTitle } = buildStreamDisplay(
      {
        resolutionDisplay, quality, cleanTitle, rawTitle: result.title, encode, displaySize,
        visualTag, audioTag, releaseGroup, indexer, edition, language, age, bitrate,
        isSeasonPack: result.isSeasonPack || false,
        ...(result.nameCheck === 'unsure' ? { nameMark: NAME_MARK } : {}),
      },
      config.entryStyle
    );

    // Every result gets a play URL that hands the Source to the Backend when the user clicks play.
    // Single-param tile URL. Infuse and other iOS external-player handoff
    // chains truncate everything after the first `&` in the URL they
    // receive, so all tile state is packed into one base64url-JSON envelope
    // under `t`. `ref` names the Source Codename: Kaiju keeps (streamLinks.ts):
    // the link never holds its address. `fbg` is the list's Regeneration
    // group; the Source plays without it once the group is gone. `title` only
    // says which release the link is of: no play reads it.
    const base = `${getBaseUrl()}${getPathPrefix()}/${streamManifestKey}/play/stream/${encodeURIComponent(streamFilename || result.title || 'stream')}`;
    const tileT = encodeTileEnvelope({
      ...(regenerationGroupId ? { fbg: regenerationGroupId } : {}),
      ...(sessionKey ? { sk: sessionKey } : {}),
      ...episodeForTile(play, result.isSeasonPack),
      ty,
      ref: refs[at],
      title: result.title,
    });
    streams.push({
      name: streamName,
      title: streamTitle,
      url: `${base}?t=${tileT}`,
      behaviorHints: { notWebReady: false, bingeGroup: type === 'series' ? BINGE_GROUP : undefined },
    });
  }

  // Prepend the Play entry: the first healthy Source, found by the Play-time check.
  // The sessionKey gate skips item pages
  // that don't have an imdbId (shouldn't happen in practice, but defensive). streams.length
  // gate suppresses the tile when there are no search results, so a lone Play entry cannot
  // obscure results from other Stremio addons.
  if (
    streams.length > 0
    && isPlayEntryActive()
    && sessionKey
  ) {
    // Pack sk + fbg into a single base64url-encoded JSON envelope so the URL
    // carries no `&`. iOS / Infuse handoff truncates URLs at the first `&`,
    // which previously dropped fbg from the request once a second param was
    // added. When auto-resolve-on-search is off, no session
    // is pre-populated for the sk and the lobby cannot fall back to a cached
    // resolution; the truncated fbg leaves the Play entry unable to look up the group at
    // all.
    const playT = encodeTileEnvelope({
      sk: sessionKey,
      ...(regenerationGroupId ? { fbg: regenerationGroupId } : {}),
    });
    const playUrl = `${getBaseUrl()}${getPathPrefix()}/${streamManifestKey}/play/stream/${PLAY_ENTRY_PATH}?t=${playT}`;
    const playDisplay = playEntryDisplay();
    streams.unshift({
      name: playDisplay.name,
      title: playDisplay.title,
      url: playUrl,
      behaviorHints: {
        notWebReady: false,
        // As a series' entries': auto-play can go on to the next episode through the Play entry.
        bingeGroup: BINGE_GROUP,
      },
    });
  }

  return { streams, regenerationGroupId, regenerationCandidates };
}
