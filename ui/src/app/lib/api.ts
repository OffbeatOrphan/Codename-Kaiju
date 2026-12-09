// The settings app's calls to Codename: Kaiju's API. The login's token is kept where the old settings app keeps it
// (`auth_token`), so signing in to one signs in to the other. A 401 means the token is gone or old: it is dropped and
// everyone listening (the auth provider) hears it, so the page asks to sign in again.

const TOKEN = 'auth_token';
const signedOut = new EventTarget();

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN);
  } catch {
    return null;
  }
}

export function setToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN, token);
    else localStorage.removeItem(TOKEN);
  } catch {
    /* private window: the login lasts this page only */
  }
}

/** Called when a call finds the login gone. Returns the unsubscribe. */
export function onSignedOut(fn: () => void): () => void {
  signedOut.addEventListener('out', fn);
  return () => signedOut.removeEventListener('out', fn);
}

export interface Reply<T> {
  status: number;
  body: T;
}

/** One JSON call. Never throws: a network failure is status 0 with `body.message` in words. */
export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<Reply<T>> {
  const token = getToken();
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    return {
      status: 0,
      body: {
        message: "Codename: Kaiju didn't answer. Check it is running, then try again.",
      } as T,
    };
  }
  if (res.status === 401 && token && !path.startsWith('/api/auth/')) {
    setToken(null);
    signedOut.dispatchEvent(new Event('out'));
  }
  const body = (await res.json().catch(() => ({ message: `Codename: Kaiju answered ${res.status}.` }))) as T;
  return { status: res.status, body };
}
