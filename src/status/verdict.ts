/**
 * The Status page's verdict: one line in words on whether everything plays, a short reason,
 * and the one action that fixes the worst thing. The worst thing wins: something that stops every play first, then
 * what is not set up, then what plays with a part failing.
 */
import type { Connections } from './connections.js';

export interface Verdict {
  level: 'ok' | 'warn' | 'danger';
  text: string;
  reason?: string;
  /** The one action: a page to go to, or checking again (the page runs the check). */
  action?: { label: string; to: string } | { label: string; check: true };
}

const NUMBER = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
const count = (n: number) => NUMBER[n] ?? String(n);

export function verdictOf(c: Connections): Verdict {
  const notSetUp = c.provider.tone === 'off' && c.indexers.tone === 'off';
  if (notSetUp) {
    return { level: 'warn', text: 'Codename: Kaiju is not set up yet.', reason: 'Four short steps: create a login, connect, set up your Biome, then install.', action: { label: 'Finish setup', to: '/setup/connect' } };
  }
  const engine = c.reactor.label ?? 'Yamata Reactor';
  if (c.reactor.tone === 'danger' || c.reactor.tone === 'off') {
    return {
      level: 'danger',
      text: c.reactor.tone === 'off' ? `Nothing can play: ${engine} is not set up.` : `Nothing can play: ${engine} is not answering.`,
      reason: c.reactor.detail ? `${c.reactor.detail}. If this stays, restart Codename: Kaiju.` : 'If this stays, restart Codename: Kaiju.',
      action: { label: 'Check again', check: true },
    };
  }
  if (c.provider.tone !== 'ok') {
    return {
      level: 'danger',
      text: c.provider.tone === 'off' ? 'Nothing can play: no Usenet provider is set up.' : 'Nothing can play: your Usenet provider is not working.',
      reason: c.provider.detail,
      action: { label: c.provider.tone === 'off' ? 'Add provider' : 'Fix provider', to: '/usenet' },
    };
  }
  if (c.indexers.tone === 'off' || c.indexers.tone === 'danger') {
    return {
      level: 'danger',
      text: c.indexers.list.length > 1 ? 'Nothing can play: every indexer is failing.'
        : c.indexers.list.length === 1 ? 'Nothing can play: your indexer is failing.'
        : 'Nothing can play: no indexer is on.',
      reason: c.indexers.detail,
      action: { label: 'Open indexers', to: '/indexers' },
    };
  }
  if (c.lookups.tmdb !== 'ok') {
    return {
      level: 'warn',
      text: c.lookups.tmdb === 'off' ? 'Some titles may not be found: the TMDB key is missing.' : 'Some titles may not be found: the TMDB key is not working.',
      reason: c.lookups.detail,
      action: { label: c.lookups.tmdb === 'off' ? 'Add TMDB key' : 'Update TMDB key', to: '/indexers' },
    };
  }
  const failing = c.indexers.list.filter((i) => i.tone === 'danger');
  const resting = c.indexers.list.filter((i) => i.tone === 'warn');
  if (resting.length > 0 && resting.length + failing.length === c.indexers.list.length) {
    return {
      level: 'warn',
      text: failing.length ? 'New titles can\'t be searched now: no indexer is answering.'
        : resting.length > 1 ? 'New titles can\'t be searched now: every indexer is resting.' : 'New titles can\'t be searched now: your indexer is resting.',
      reason: c.indexers.detail,
      action: { label: 'Open indexers', to: '/indexers' },
    };
  }
  if (failing.length) {
    const one = failing.length === 1;
    return {
      level: 'warn',
      text: `Everything plays. ${count(failing.length)} indexer${one ? ' is' : 's are'} failing.`,
      reason: failing.map((f) => `${f.name}: ${f.message}`).join('; '),
      action: { label: one ? `Fix ${failing[0].name}` : 'Open indexers', to: '/indexers' },
    };
  }
  if (c.lookups.tvdb === 'danger') {
    return { level: 'warn', text: 'Everything plays. The TVDB key is not working.', reason: c.lookups.detail, action: { label: 'Update TVDB key', to: '/indexers' } };
  }
  if (resting.length) return { level: 'ok', text: 'Everything plays.', reason: `Resting: ${resting.map((r) => `${r.name} (${r.message})`).join('; ')}.` };
  return { level: 'ok', text: 'Everything plays.', reason: `${engine}, your provider, every indexer and TMDB answer.` };
}
