/**
 * Provider Operations
 *
 * Provides create, read and update operations for Usenet
 * health-check providers.
 */

import crypto from 'crypto';
import type { UsenetProvider } from '../types.js';
import { changeConfig, configData, saveConfigFile } from './schema.js';

export function getProviders(): UsenetProvider[] {
  return [...(configData.healthChecks?.providers || [])];
}

/**
 * Codename: Kaiju's Usenet provider, the one entered once: the first switched-on main provider that has an address.
 * The Usenet page shows and saves it, setup counts it, the Yamata Reactor gets it and Status checks it, all by this
 * one rule (two copies could drift: a first entry with no address would leave the Yamata Reactor with none).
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
