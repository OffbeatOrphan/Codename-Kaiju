/**
 * server.ts's second import, before any module that asks anything: no axios request of the app reads HTTP_PROXY /
 * HTTPS_PROXY. A proxy set on the machine would otherwise send the searches and title lookups (axios) one way and the
 * NZB grabs (fetch) another. Node's fetch reads those variables only when NODE_USE_ENV_PROXY (or --use-env-proxy) is
 * set, which this does not undo: with it set, the grabs would still go through the proxy. Each indexer request also
 * passes `proxy: false` itself (src/indexerFetch.ts's indexerAxiosOptions).
 */
import axios from 'axios';

axios.defaults.proxy = false;
