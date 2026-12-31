/** Reads a Newznab error reply's `<error>` tag out of a body, without parsing the whole of it as XML. */

/** Prefix scanned when reading a Newznab `<error ...>` reply outside full XML parsing. */
const ERROR_TAG_SCAN_CHARS = 16 * 1024;
/** Maximum slice of one `<error ...>` tag examined for `code` and `description`. */
const ERROR_TAG_MAX_CHARS = 4 * 1024;

/**
 * Bounded single-pass read of a Newznab `<error code="…" description="…"/>` tag near the start of a reply.
 * Returns null when no `<error` element begins within the scanned prefix.
 */
export function parseNewznabErrorTag(body: string): { code?: string; description?: string } | null {
  const head = body.length > ERROR_TAG_SCAN_CHARS ? body.slice(0, ERROR_TAG_SCAN_CHARS) : body;
  const startMatch = /<error(?=\s|\/|>)/i.exec(head);
  if (!startMatch) return null;
  const start = startMatch.index;
  const limit = Math.min(head.length, start + ERROR_TAG_MAX_CHARS);
  let quote: string | null = null;
  let end = limit;
  for (let i = start + startMatch[0].length; i < limit; i++) {
    const ch = head[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      end = i + 1;
      break;
    }
  }
  const tag = head.slice(start, end);
  const codeMatch = /\bcode=(?:"(\d+)"|'(\d+)')/i.exec(tag);
  const descMatch = /\bdescription=(?:"([^"]*)"|'([^']*)')/i.exec(tag);
  return {
    code: codeMatch?.[1] ?? codeMatch?.[2],
    description: descMatch?.[1] ?? descMatch?.[2],
  };
}
