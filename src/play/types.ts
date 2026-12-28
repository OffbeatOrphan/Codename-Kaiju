/**
 * Stream handling types shared by the stream handler, the caches and Regeneration.
 */

import type { PlayContext } from './playContext.js';

export interface StreamData {
  nzoId: string;
  videoPath: string;
  videoSize: number;
  /** Files the Backend said it holds for this Source (names or paths), for the first-byte log line. */
  offered?: string[];
  /** Release name of the Source, set on the Play entry's session so a press can name what it plays. */
  sourceTitle?: string;
}

/** One indexer's Source of a Release: its link, release name and size on that indexer. */
export interface ReleaseSource {
  nzbUrl: string;
  title: string;
  indexerName: string;
  size?: number;
}

/** A Release as the Walk plays it: its first Source's fields, and every Source it has (`sources`). */
export interface RegenerationCandidate {
  nzbUrl: string;
  title: string;
  indexerName: string;
  size?: number;
  isSeasonPack?: boolean;
  /** A season pack's size per episode, or that of a file of several episodes, as the sort reads it (Gemini). Absent when its episodes are not counted. */
  episodeSize?: number;
  /** A remade show's season pack with no year in its name: it may be the other version's, so the remake filter lists it
   *  last, and the Hunt lets it go before no Source without this mark. */
  listedLast?: boolean;
  /** Search Flow's mark: sure (passes the strict name rule) or maybe (the loose rule kept it alone), and why.
   *  The Play entry's Walk tries the sure Sources first. Absent in a group saved before Search Flow. */
  flow?: 'sure' | 'maybe';
  flowWhy?: string;
  /** The extra proof that made a maybe sure: at list time, or the Play-time check's (the NZB's video file). */
  proof?: string;
  /** An odd name the name lookup left unsure: it is hunted after every other maybe, and its list entry says so. */
  nameCheck?: 'unsure';
  /** The Release's Sources, one per indexer, in search order. Absent in a group saved by an older Version: then the
   *  candidate is its only Source. */
  sources?: ReleaseSource[];
  /** The ways that found it (Kaiju Search's FoundBy): Search memory remembers the way a played Source was found
   *  and the Walk tries what its way found first. Absent in a group saved by an older Version. */
  foundBy?: string[];
  /** Audio languages reported by the indexer(s) for this Release. Absent when none or in a group saved by an older Version. */
  indexerLanguages?: string[];
  /** Subtitle languages reported by the indexer(s) for this Release. Absent when none or in a group saved by an older Version. */
  indexerSubtitles?: string[];
  /** When the Release was uploaded, in milliseconds since the Unix epoch (the oldest valid date across its indexers).
   *  Absent when unknown, unreadable, or in a group saved by an older Version. */
  postedAt?: number;
}

export interface RegenerationGroup {
  candidates: RegenerationCandidate[];
  /** What a play of this list is for, made once when the list was built. */
  context: PlayContext;
  createdAt: number;
  /** Where the backup indexers' Sources begin in `candidates`, once the backups asked when every sure Source failed
   *  have answered: a clicked entry's hunt puts them after its sure Sources. Absent until then. */
  backupsFrom?: number;
}
