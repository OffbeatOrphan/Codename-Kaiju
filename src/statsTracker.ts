/**
 * Stats Tracker
 * Tracks indexer performance statistics
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { withoutSavedSecrets } from './config/savedSecrets.js';
import { replaceFile } from './utils/replaceFile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STATS_FILE = path.join(__dirname, '..', 'config', 'stats.json');

export interface IndexerStats {
  indexerName: string;
  totalQueries: number;
  successfulQueries: number;
  failedQueries: number;
  totalResults: number;
  totalGrabs: number;
  avgResponseTime: number;
  lastQueried: string | null;
  lastGrabbed: string | null;
  queryHistory: Array<{
    timestamp: string;
    success: boolean;
    responseTime: number;
    resultCount: number;
    errorMessage?: string;
  }>;
  grabHistory: Array<{
    timestamp: string;
    title: string;
    /** How long the NZB download took; absent for grabs recorded before. */
    downloadMs?: number;
  }>;
}

interface StatsData {
  indexers: { [key: string]: IndexerStats };
  globalStats: {
    totalQueries: number;
    totalResults: number;
    totalGrabs: number;
    avgResponseTime: number;
  };
}

let statsData: StatsData = {
  indexers: {},
  globalStats: {
    totalQueries: 0,
    totalResults: 0,
    totalGrabs: 0,
    avgResponseTime: 0,
  },
};

// Load stats from file
function loadStatsFile(): StatsData {
  try {
    if (fs.existsSync(STATS_FILE)) {
      const data = fs.readFileSync(STATS_FILE, 'utf-8');
      return JSON.parse(data);
    }
  } catch (error) {
    console.error('Error loading stats file:', error);
  }
  
  return {
    indexers: {},
    globalStats: {
      totalQueries: 0,
      totalGrabs: 0,
      totalResults: 0,
      avgResponseTime: 0,
    },
  };
}

// Save stats to file
function saveStatsFile(): void {
  try {
    fs.mkdirSync(path.dirname(STATS_FILE), { recursive: true });
    replaceFile(STATS_FILE, JSON.stringify(statsData, null, 2), 0o600);
  } catch (error) {
    console.error('Error saving stats file:', error);
  }
}

// Initialize stats
statsData = loadStatsFile();

// Resolve an indexer name to its stored key, matching case-insensitively when no
// exact key exists. Prevents capitalization differences from creating two stats rows.
function findIndexerKey(indexerName: string): string {
  const name = typeof indexerName === 'string' ? indexerName : '(unknown)';
  if (statsData.indexers[name]) return name;
  const lower = name.toLowerCase();
  for (const key of Object.keys(statsData.indexers)) {
    if (key.toLowerCase() === lower) return key;
  }
  return name;
}

/** Maximum characters kept for a single query error in stats.json. */
const MAX_ERROR_MESSAGE_CHARS = 500;

function storedErrorMessage(errorMessage: string | undefined): string | undefined {
  if (errorMessage === undefined) return undefined;
  return withoutSavedSecrets(errorMessage, MAX_ERROR_MESSAGE_CHARS);
}

// Track a query
export function trackQuery(
  indexerName: string,
  success: boolean,
  responseTime: number,
  resultCount: number,
  errorMessage?: string
): void {
  const key = findIndexerKey(indexerName);
  if (!statsData.indexers[key]) {
    statsData.indexers[key] = {
      indexerName: key,
      totalQueries: 0,
      successfulQueries: 0,
      failedQueries: 0,
      totalResults: 0,
      totalGrabs: 0,
      avgResponseTime: 0,
      lastQueried: null,
      lastGrabbed: null,
      queryHistory: [],
      grabHistory: [],
    };
  }

  const indexer = statsData.indexers[key];
  
  // Update indexer stats
  indexer.totalQueries++;
  if (success) {
    indexer.successfulQueries++;
    indexer.totalResults += resultCount;
  } else {
    indexer.failedQueries++;
  }
  
  // Calculate new average response time
  const totalTime = indexer.avgResponseTime * (indexer.totalQueries - 1) + responseTime;
  indexer.avgResponseTime = Math.round(totalTime / indexer.totalQueries);
  
  indexer.lastQueried = new Date().toISOString();
  
  // Add to history (keep last 100 queries per indexer)
  indexer.queryHistory.push({
    timestamp: new Date().toISOString(),
    success,
    responseTime,
    resultCount,
    errorMessage: storedErrorMessage(errorMessage),
  });
  
  if (indexer.queryHistory.length > 100) {
    indexer.queryHistory.shift();
  }
  
  // Update global stats
  statsData.globalStats.totalQueries++;
  if (success) {
    statsData.globalStats.totalResults += resultCount;
  }
  
  const allResponseTimes = Object.values(statsData.indexers)
    .map(i => i.avgResponseTime * i.totalQueries)
    .reduce((a, b) => a + b, 0);
  statsData.globalStats.avgResponseTime = Math.round(
    allResponseTimes / statsData.globalStats.totalQueries
  );
  
  saveStatsFile();
}

// Get stats for a specific indexer
export function getIndexerStats(indexerName: string): IndexerStats | null {
  return statsData.indexers[findIndexerKey(indexerName)] || null;
}

// Reset all stats
export function resetAllStats(): void {
  statsData = {
    indexers: {},
    globalStats: {
      totalQueries: 0,
      totalGrabs: 0,
      totalResults: 0,
      avgResponseTime: 0,
    },
  };
  saveStatsFile();
}

// Track a grab (when NZB is actually downloaded/selected)
export function trackGrab(indexerName: string, title: string, downloadMs?: number): void {
  const key = findIndexerKey(indexerName);
  if (!statsData.indexers[key]) {
    statsData.indexers[key] = {
      indexerName: key,
      totalQueries: 0,
      successfulQueries: 0,
      failedQueries: 0,
      totalResults: 0,
      totalGrabs: 0,
      avgResponseTime: 0,
      lastQueried: null,
      lastGrabbed: null,
      queryHistory: [],
      grabHistory: [],
    };
  }

  const indexer = statsData.indexers[key];
  
  // Ensure new fields exist for backward compatibility
  if (!indexer.grabHistory) {
    indexer.grabHistory = [];
  }
  if (indexer.totalGrabs === undefined) {
    indexer.totalGrabs = 0;
  }
  if (!indexer.lastGrabbed) {
    indexer.lastGrabbed = null;
  }
  
  indexer.totalGrabs++;
  indexer.lastGrabbed = new Date().toISOString();
  
  // Add to grab history (keep last 100)
  indexer.grabHistory.push({
    timestamp: new Date().toISOString(),
    title,
    ...(downloadMs !== undefined ? { downloadMs } : {}),
  });
  
  if (indexer.grabHistory.length > 100) {
    indexer.grabHistory.shift();
  }
  // Update global stats
  if (!statsData.globalStats.totalGrabs) {
    statsData.globalStats.totalGrabs = 0;
  }
  statsData.globalStats.totalGrabs++;


  saveStatsFile();
}

/** The NZB downloads `recentNzbDownloadMs` averages: the indexer's last ones with a time. */
const RECENT_NZB_DOWNLOADS = 10;

/**
 * How long an indexer's recent NZB downloads took, on average (ms): its last RECENT_NZB_DOWNLOADS timed grabs.
 * Undefined when it has none. A Release's NZB is fetched from the indexer with the lowest.
 */
export function recentNzbDownloadMs(indexerName: string): number | undefined {
  const timed = (statsData.indexers[findIndexerKey(indexerName)]?.grabHistory ?? [])
    .filter(g => typeof g.downloadMs === 'number').slice(-RECENT_NZB_DOWNLOADS);
  if (timed.length === 0) return undefined;
  return timed.reduce((sum, g) => sum + g.downloadMs!, 0) / timed.length;
}
