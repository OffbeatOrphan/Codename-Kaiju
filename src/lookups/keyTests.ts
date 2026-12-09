/**
 * The title lookups' keys: TMDB's and TVDB's, tested before they are saved, with the result said in words.
 *
 * TMDB takes either credential: the long "API Read Access Token" (starts with `eyJ`) as a Bearer token, or the short
 * v3 "API Key" as `api_key` (the same rule as idResolver's). TVDB's v4 login takes the key as `apikey` and, for a
 * subscriber ("user-supported") key, the PIN as `pin`; without a PIN, `pin` must be left out entirely (TVDB's spec).
 */

/** TVDB's login body: `pin` only when one is set. The title resolver and the key test both log in with it. */
export function tvdbLoginBody(apikey: string, pin?: string): { apikey: string; pin?: string } {
  const p = pin?.trim();
  return p ? { apikey, pin: p } : { apikey };
}

/** TMDB's rule for which credential a key is: the Read Access Token is long or starts with `eyJ`. */
export const isTmdbReadAccessToken = (key: string) => key.length > 40 || key.startsWith('eyJ');

export interface KeyTest { ok: boolean; message: string }

const unreachable = (who: string, e: unknown) => {
  const cause = (e as { cause?: { code?: string } })?.cause?.code;
  const why = (e as Error)?.name === 'TimeoutError' ? 'no answer in 10 seconds' : cause ?? (e as Error)?.message ?? 'no answer';
  return `Couldn't reach ${who} (${why}). Check Codename: Kaiju can reach the internet, then try again.`;
};

export async function testTmdbKey(key: string): Promise<KeyTest> {
  const token = isTmdbReadAccessToken(key);
  const url = token
    ? 'https://api.themoviedb.org/3/configuration'
    : `https://api.themoviedb.org/3/configuration?api_key=${encodeURIComponent(key)}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: token ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    return { ok: false, message: unreachable('TMDB', e) };
  }
  if (res.ok) return { ok: true, message: 'Key works' };
  if (res.status === 401) {
    return { ok: false, message: 'TMDB says this key is not valid. Check you copied the long “API Read Access Token”.' };
  }
  return { ok: false, message: `TMDB answered ${res.status}. Try again in a minute.` };
}

export async function testTvdbKey(key: string, pin?: string): Promise<KeyTest> {
  const body = tvdbLoginBody(key, pin);
  let res: Response;
  try {
    res = await fetch('https://api4.thetvdb.com/v4/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    return { ok: false, message: unreachable('TVDB', e) };
  }
  if (res.ok) {
    const token = await res.json().then((j: any) => j?.data?.token, () => undefined);
    return token ? { ok: true, message: 'Key works' } : { ok: false, message: 'TVDB answered without a login. Try again in a minute.' };
  }
  if (res.status === 401) {
    return {
      ok: false,
      message: body.pin
        ? 'TVDB refused this key and PIN. Check both; a PIN goes only with a subscriber key.'
        : 'TVDB says this key is not valid. If it is a subscriber key, add your PIN.',
    };
  }
  return { ok: false, message: `TVDB answered ${res.status}. Try again in a minute.` };
}
