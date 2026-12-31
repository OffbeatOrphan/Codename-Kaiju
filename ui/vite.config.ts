/**
 * Codename: Kaiju's settings app: React 19, Tailwind 4, built into dist/.
 * Dev server on port 3000, proxying the API, health and manifest-key routes to the backend on 1337.
 */
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src/app', import.meta.url)) },
  },
  server: {
    port: 3000,
    // The pages, and the modules they share with the server; nothing else of the repository, such as config/
    fs: { allow: ['.', '../src/biome', '../src/indexers/rateLimits.ts', '../src/config/fixedValues.ts'] },
    proxy: {
      '/api': 'http://localhost:1337',
      '/health': 'http://localhost:1337',
      '^/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}': 'http://localhost:1337',
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
});
