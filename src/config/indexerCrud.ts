/**
 * Indexer CRUD Operations
 *
 * Provides create, read, update, delete, and reorder operations
 * for Codename: Kaiju's own indexers.
 */

import type { UsenetIndexer } from '../types.js';
import { changeConfig, configData, saveConfigFile } from './schema.js';

export function getIndexers(): UsenetIndexer[] {
  return [...configData.indexers];
}

export function getIndexer(name: string): UsenetIndexer | undefined {
  return configData.indexers.find(i => i.name === name);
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
  return changeConfig(() => {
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
}

export function deleteIndexer(name: string): void {
  return changeConfig(() => {
    const index = configData.indexers.findIndex(i => i.name === name);

    if (index === -1) {
      throw new Error('Indexer not found');
    }

    configData.indexers.splice(index, 1);

    // Clean up the orphaned proxy entry for the deleted indexer
    if (configData.proxyIndexers) delete configData.proxyIndexers[name];

    saveConfigFile(configData);
  });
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
