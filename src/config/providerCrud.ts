/**
 * Provider CRUD Operations
 *
 * Provides create, read, update, delete, and reorder operations
 * for Usenet health-check providers.
 */

import crypto from 'crypto';
import type { UsenetProvider } from '../types.js';
import { changeConfig, configData, saveConfigFile } from './schema.js';

export function getProviders(): UsenetProvider[] {
  return [...(configData.healthChecks?.providers || [])];
}

/**
 * Codename: Kaiju's Usenet provider, the one entered once: the first switched-on main provider that has an address.
 * The Usenet page shows and saves it, setup counts it, the built-in AltMount gets it and Status checks it, all by this
 * one rule (two copies could drift: a first entry with no address would leave AltMount with none).
 */
export function appProvider(providers: UsenetProvider[]): UsenetProvider | undefined {
  return providers.find(p => p.enabled && p.type !== 'backup' && !!p.host);
}

export function addProvider(provider: Omit<UsenetProvider, 'id'>): UsenetProvider {
  return changeConfig(() => {
    if (!configData.healthChecks) {
      configData.healthChecks = {
        providers: [],
      };
    }

    const newProvider: UsenetProvider = {
      ...provider,
      id: crypto.randomUUID()
    };

    configData.healthChecks.providers.push(newProvider);
    saveConfigFile(configData);
    return newProvider;
  });
}

export function updateProvider(id: string, updates: Partial<UsenetProvider>): UsenetProvider {
  return changeConfig(() => {
    const providers = configData.healthChecks?.providers;
    if (!providers) throw new Error('No health check providers configured');

    const index = providers.findIndex(p => p.id === id);
    if (index === -1) throw new Error('Provider not found');

    providers[index] = { ...providers[index], ...updates, id }; // Preserve id
    saveConfigFile(configData);
    return providers[index];
  });
}

export function deleteProvider(id: string): void {
  return changeConfig(() => {
    const providers = configData.healthChecks?.providers;
    if (!providers) throw new Error('No health check providers configured');

    const index = providers.findIndex(p => p.id === id);
    if (index === -1) throw new Error('Provider not found');

    providers.splice(index, 1);
    saveConfigFile(configData);
  });
}

export function reorderProviders(orderedIds: string[]): void {
  return changeConfig(() => {
    if (!configData.healthChecks) throw new Error('No health check config');
    const existing = configData.healthChecks.providers;

    // Validate: same IDs, just reordered
    const existingIds = new Set(existing.map(p => p.id));
    const incomingIds = new Set(orderedIds);
    if (existingIds.size !== incomingIds.size || ![...existingIds].every(id => incomingIds.has(id))) {
      throw new Error('Reorder must contain exactly the same provider IDs');
    }

    // Reorder by mapping IDs to existing provider objects
    const byId = new Map(existing.map(p => [p.id, p]));
    configData.healthChecks.providers = orderedIds.map(id => byId.get(id)!);
    saveConfigFile(configData);
  });
}
