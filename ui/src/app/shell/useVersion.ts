import { useEffect, useState } from 'react';

/** The version Codename: Kaiju runs, from its public health route; null until it answers. */
export function useVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch('/health')
      .then((r) => (r.ok ? r.json() : null))
      .then((h: { version?: unknown } | null) => {
        if (live && typeof h?.version === 'string') setVersion(h.version);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return version;
}
