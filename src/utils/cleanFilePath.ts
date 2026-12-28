/**
 * A file path made plain before it goes on to the Yamata Reactor: backslashes become slashes, doubled slashes and "." steps
 * go. Null for one that is empty, climbs up with "..", or holds a control character.
 */
export function cleanFilePath(raw: string): string | null {
  if (typeof raw !== 'string' || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  const rooted = raw.replace(/\\/g, '/').startsWith('/');
  const parts: string[] = [];
  for (const part of raw.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  if (parts.length === 0) return null;
  return (rooted ? '/' : '') + parts.join('/');
}
