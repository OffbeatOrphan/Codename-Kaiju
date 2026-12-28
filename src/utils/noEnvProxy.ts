/**
 * server.ts's second import, before any module that asks anything: no axios request of the app reads HTTP_PROXY /
 * HTTPS_PROXY. A proxy set on the machine would otherwise send the searches, title lookups and NZB grabs (axios) one
 * way and what the app asks with Node's fetch another. Node's fetch reads those variables only when NODE_USE_ENV_PROXY
 * (or --use-env-proxy) is set, which this does not undo. Each indexer request also passes `proxy: false` itself
 * (src/indexerFetch.ts).
 */
import axios from 'axios';

axios.defaults.proxy = false;
