/**
 * Health check routes — /api/health-check/*
 *
 * NNTP connection test and usenet provider CRUD:
 *   POST   /api/health-check/test                   — Test NNTP connection
 *   GET    /api/health-check/providers               — List providers
 *   POST   /api/health-check/providers               — Add provider
 *   PUT    /api/health-check/providers/:id           — Update provider
 *   DELETE /api/health-check/providers/:id           — Delete provider
 *   POST   /api/health-check/providers/reorder       — Reorder providers
 */

import { Router } from 'express';
import type { UsenetProvider } from '../types.js';
import { requireAuth } from '../auth/authMiddleware.js';
import { tlsConnectOptions, describeTlsError } from '../health/nntpConnection.js';
import { testUsenetLogin } from '../health/usenetLoginTest.js';
import { distributor } from '../distributor/index.js';

interface HealthCheckDeps {
  getProviders: () => UsenetProvider[];
  addProvider: (provider: Omit<UsenetProvider, 'id'>) => UsenetProvider;
  updateProvider: (id: string, updates: Partial<UsenetProvider>) => UsenetProvider;
  deleteProvider: (id: string) => void;
  reorderProviders: (orderedIds: string[]) => void;
  /** After a provider is added, changed, removed or reordered: the built-in AltMount gets it. Never throws. */
  onProvidersChanged?: () => Promise<unknown>;
}

export function createHealthCheckRoutes(deps: HealthCheckDeps): Router {
  const router = Router();
  const { getProviders, addProvider, updateProvider, deleteProvider, reorderProviders } = deps;
  const providersChanged = () => deps.onProvidersChanged?.() ?? Promise.resolve();

  // Usenet provider connection test endpoint
  router.post('/test', async (req, res) => {
    try {
      const { host, port, useTLS, username, password } = req.body;

      if (!host || !port) {
        return res.status(400).json({ success: false, message: 'Host and port are required' });
      }

      // While the Distributor is in use, it alone talks to the provider.
      if (distributor.inUse()) {
        const r = await testUsenetLogin({ host, port: Number(port), useTLS: !!useTLS, username: username || '', password: password || '' });
        return res.status(r.ok ? 200 : r.rejected ? 502 : 500).json({ success: r.ok, message: r.message });
      }

      const netModule = await import('net');
      const tlsModule = await import('tls');

      return new Promise<void>((resolve) => {
        let socket: any;

        const timeout = setTimeout(() => {
          if (socket) socket.destroy();
          res.status(500).json({ success: false, message: 'Connection timeout' });
          resolve();
        }, 10000);

        let authenticated = false;
        let buffer = '';

        socket = useTLS
          ? tlsModule.connect(tlsConnectOptions(host, port))
          : netModule.connect({ host, port });

        socket.on('data', (data: Buffer) => {
          buffer += data.toString();
          const lines = buffer.split('\r\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            console.log(`\u{1F4E1} NNTP: ${line}`);

            if (line.startsWith('200') || line.startsWith('201')) {
              if (username && password) {
                socket.write(`AUTHINFO USER ${username}\r\n`);
              } else {
                clearTimeout(timeout);
                socket.destroy();
                res.json({ success: true, message: 'Connected successfully (no authentication)' });
                resolve();
              }
            }
            else if (line.startsWith('381')) {
              socket.write(`AUTHINFO PASS ${password}\r\n`);
            }
            else if (line.startsWith('281')) {
              authenticated = true;
              clearTimeout(timeout);
              socket.destroy();
              res.json({ success: true, message: 'Connected and authenticated successfully' });
              resolve();
            }
            else if (line.startsWith('481') || line.startsWith('482')) {
              clearTimeout(timeout);
              socket.destroy();
              res.status(502).json({ success: false, message: 'Authentication failed: Invalid username or password' });
              resolve();
            }
            else if (line.startsWith('4') || line.startsWith('5')) {
              clearTimeout(timeout);
              socket.destroy();
              res.status(500).json({ success: false, message: `Server error: ${line}` });
              resolve();
            }
          }
        });

        socket.on('error', (error: Error) => {
          clearTimeout(timeout);
          res.status(500).json({
            success: false,
            message: `Connection error: ${describeTlsError(error, host, port).message}`
          });
          resolve();
        });

        socket.on('end', () => {
          clearTimeout(timeout);
          if (!authenticated && username) {
            res.status(500).json({ success: false, message: 'Connection closed unexpectedly' });
            resolve();
          }
        });
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: `Test failed: ${(error as Error).message}`
      });
    }
  });

  // Usenet provider CRUD endpoints
  router.get('/providers', (req, res) => {
    res.json(getProviders());
  });

  router.post('/providers', async (req, res) => {
    try {
      const { name, host, port, useTLS, username, password, enabled, type, connections } = req.body;

      if (!name || !host) {
        return res.status(400).json({ error: 'Name and host are required' });
      }

      const provider = addProvider({
        name,
        host,
        port: port || 563,
        useTLS: useTLS ?? true,
        username: username || '',
        password: password || '',
        enabled: enabled ?? true,
        type: type || 'pool',
        ...(typeof connections === 'number' && connections > 0 ? { connections } : {}),
      });
      await providersChanged();
      res.status(201).json(provider);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  router.put('/providers/:id', async (req, res) => {
    try {
      const provider = updateProvider(req.params.id, req.body);
      await providersChanged();
      res.json(provider);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  router.delete('/providers/:id', async (req, res) => {
    try {
      deleteProvider(req.params.id);
      await providersChanged();
      res.status(204).send();
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  router.post('/providers/reorder', async (req, res) => {
    try {
      const { orderedIds } = req.body;
      if (!Array.isArray(orderedIds)) {
        return res.status(400).json({ error: 'orderedIds must be an array of provider IDs' });
      }
      reorderProviders(orderedIds);
      await providersChanged();
      res.json({ success: true });
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  return router;
}
