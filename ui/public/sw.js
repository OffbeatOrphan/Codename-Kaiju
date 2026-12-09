// The old settings app installed a service worker here; this one replaces it and removes itself, so no browser keeps
// serving the old app from a stale worker.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', () => self.registration.unregister());
