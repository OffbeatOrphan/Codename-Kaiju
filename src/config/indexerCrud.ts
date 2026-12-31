/**
 * Indexer CRUD Operations
 *
 * Provides create, read, update, delete, and reorder operations
 * for Codename: Kaiju's own indexers.
 */

import type { UsenetIndexer } from '../types.js';
import { changeConfig, configData, saveConfigFile } from './schema.js';
import { cooldown } from '../indexers/cooldown.js';
import { dayCounts } from '../indexers/dayCounts.js';
import { forgetIndexerState, renameIndexerState } from '../indexers/state.js';

export function getIndexers(): UsenetIndexer[] {
  return [...configData.indexers];
}

export function addIndexer(indexer: Omit<UsenetIndexer, 'enabled'>): UsenetIndexer {
  return changeConfig(() => {
    const newIndexer: UsenetIndexer = {
      ...indexer,
      enabled: true,
    };

    // Check for duplicate names
    if (configData.indexers.some(i => i.name === newIndexer.name)) {
      throw new Error('Indexer with this name already exists');
    }

    configData.indexers.push(newIndexer);
    saveConfigFile(configData);
    return newIndexer;
  });
}

export function updateIndexer(name: string, updates: Partial<UsenetIndexer>): UsenetIndexer {
  const before = configData.indexers.find(i => i.name === name);
  const updated = changeConfig(() => {
    const index = configData.indexers.findIndex(i => i.name === name);

    if (index === -1) {
      throw new Error('Indexer not found');
    }

    // If renaming, check for duplicate
    if (updates.name && updates.name !== name) {
      if (configData.indexers.some(i => i.name === updates.name)) {
        throw new Error('Indexer with this name already exists');
      }
    }

    configData.indexers[index] = {
      ...configData.indexers[index],
      ...updates,
    };

    saveConfigFile(configData);
    return configData.indexers[index];
  });
  if (updated.name !== name) renameIndexerState(name, updated.name);
  if (before && updated.apiKey !== before.apiKey) cooldown.keyChanged(updated.name, before.apiKey);
  dayCounts.followLimits(updated.name);
  return updated;
}

export function deleteIndexer(name: string): void {
  changeConfig(() => {
    const index = configData.indexers.findIndex(i => i.name === name);

    if (index === -1) {
      throw new Error('Indexer not found');
    }

    configData.indexers.splice(index, 1);

    saveConfigFile(configData);
  });
  forgetIndexerState(name);
}

export function reorderIndexers(indexers: UsenetIndexer[]): void {
  return changeConfig(() => {
    // Validate that the reordered list contains the same indexers
    if (indexers.length !== configData.indexers.length) {
      throw new Error('Indexer count mismatch');
    }

    // Update the order
    configData.indexers = indexers;
    saveConfigFile(configData);
  });
}
