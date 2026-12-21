/**
 * One of Codename: Kaiju's own files (config.json, users.json) read as JSON, whole or not at all, or what is wrong with it in
 * words of our own: JSON.parse's quote the file, which holds keys. Bytes that are no UTF-8 are refused too: read loosely,
 * the next save would write other letters over them. The Updater reads them as strictly (installer/codename_kaiju.py,
 * files_are_whole).
 */
export function wholeJson(bytes: Buffer): { value: unknown } | { wrong: string } {
  try {
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)) };
  } catch {
    return { wrong: bytes.length === 0 ? 'it is empty' : 'it is not whole JSON' };
  }
}
