// Fake AniList (GraphQL, graphql.anilist.co) for the integration world: it answers from calls
// captured from AniList for the 10 anime proof titles (tests/fixtures/anilist/proof-titles.json, each
// `{ query, variables, status, body }`), and like AniList for anything else.
// What it serves: `Media(...)` and `Page(...) { media(...) }` with the arguments id, idMal, search, type, format,
// format_in, page and perPage. The entries are every Media record the captures hold (relation nodes are partial
// records); a search answers the entries the captured search with the same string answered, in AniList's order, and
// a search never captured finds nothing (an empty page; `Media(search:)` AniList's 404 "Not Found."). As GraphQL
// does, it answers only the fields a query selects (aliases too). A field no capture holds anywhere is AniList's 400
// "Cannot query field"; a field captured for other entries but not this one answers 500 naming it: capture it.
// tests/unit/fake-anilist-shape.test.ts holds the fake to the captured replies.
// A scenario may make AniList answer a search otherwise, with captured entries and copies of them under ids of their own
// (`copy(id, newId, fields)`, `answerSearch(search, ids)`, which returns the undo): an ambiguous match, as no capture
// holds one, or a new anime, a copy with names of its own.
// Contract: { url, asked[] ({ query, variables }), copy, answerSearch }.

const MEDIA_ARGS = new Set(['id', 'idMal', 'search', 'type', 'format', 'format_in']);

/** Tokens of a GraphQL document, each with its 1-based line and column. */
function tokenize(text) {
  const tokens = [];
  const re = /\s+|,|#[^\n]*|("(?:[^"\\]|\\.)*")|(-?\d+(?:\.\d+)?)|([A-Za-z_]\w*)|(\.\.\.|[{}():$!=[\]@])/gy;
  let m;
  while (re.lastIndex < text.length && (m = re.exec(text))) {
    const before = text.slice(0, m.index);
    const at = { line: before.split('\n').length, column: m.index - before.lastIndexOf('\n') };
    if (m[1]) tokens.push({ kind: 'string', value: JSON.parse(m[1]), ...at });
    else if (m[2]) tokens.push({ kind: 'number', value: Number(m[2]), ...at });
    else if (m[3]) tokens.push({ kind: 'name', value: m[3], ...at });
    else if (m[4]) tokens.push({ kind: 'punct', value: m[4], ...at });
  }
  if (re.lastIndex < text.length) throw new Error(`Syntax Error: unexpected character at ${re.lastIndex}`);
  return tokens;
}

/** The query's top selection set: [{ name, alias, args, selections, line, column }]. */
function parse(text, variables) {
  const t = tokenize(text);
  let i = 0;
  const peek = v => t[i]?.value === v;
  const take = v => { if (v !== undefined && t[i]?.value !== v) throw new Error(`Syntax Error: expected ${v}`); return t[i++]; };
  const value = () => {
    const tok = take();
    if (tok.value === '$') return variables[take().value];
    if (tok.value === '[') { const list = []; while (!peek(']')) list.push(value()); take(']'); return list; }
    if (tok.kind === 'name') return tok.value === 'true' ? true : tok.value === 'false' ? false : tok.value === 'null' ? null : tok.value;
    return tok.value;
  };
  const selectionSet = () => {
    take('{');
    const out = [];
    while (!peek('}')) {
      if (peek('...')) throw new Error('Syntax Error: the fake AniList takes no fragments');
      const first = take();
      let name = first.value, alias;
      if (peek(':')) { take(':'); alias = name; name = take().value; }
      const args = {};
      if (peek('(')) { take('('); while (!peek(')')) { const k = take().value; take(':'); args[k] = value(); } take(')'); }
      out.push({ name, alias, args, selections: peek('{') ? selectionSet() : undefined, line: first.line, column: first.column });
    }
    take('}');
    return out;
  };
  if (peek('query')) {
    take('query');
    if (t[i]?.kind === 'name') take();
    if (peek('(')) { let depth = 0; do { const v = take().value; if (v === '(') depth++; if (v === ')') depth--; } while (depth > 0); }
  }
  return selectionSet();
}

class GraphqlError extends Error {
  constructor(status, message, at) { super(message); this.status = status; this.at = at; }
}

/** `calls`: the captured calls, as tests/fixtures/anilist/proof-titles.json holds them. */
export async function createFakeAnilist(listen, calls) {
  const full = new Map();     // id -> a Media record as captured at the top of a reply
  const partial = new Map();  // id -> the fields a relation node holds
  const searches = new Map(); // search string -> ids, in AniList's order
  const known = new Set();    // every Media field some capture holds
  const note = (m, into) => {
    Object.keys(m).forEach(k => known.add(k));
    into.set(m.id, { ...into.get(m.id), ...m });
    for (const e of m.relations?.edges ?? []) note(e.node, partial);
  };
  for (const c of calls) {
    const d = c.body?.data ?? {};
    const media = d.Page?.media ?? (d.Media ? [d.Media] : []);
    media.forEach(m => note(m, full));
    if (typeof c.variables?.search === 'string' && d.Page) searches.set(c.variables.search, media.map(m => m.id));
  }
  const record = id => full.get(id) ?? partial.get(id);

  const project = (obj, selections) => {
    const out = {};
    for (const s of selections) {
      let v = obj[s.name];
      if (!(s.name in obj)) {
        if (s.name === '__typename') v = 'Media';
        else if (!known.has(s.name)) throw new GraphqlError(400, `Cannot query field "${s.name}" on type "Media".`, s);
        else if (obj.id !== undefined && full.get(obj.id) && s.name in full.get(obj.id)) v = full.get(obj.id)[s.name];
        else throw new GraphqlError(500, `the fake AniList holds no "${s.name}" for media ${obj.id}: capture it (tests/fixtures/anilist/README.md)`, s);
      }
      out[s.alias ?? s.name] = v === null || v === undefined || !s.selections ? v ?? null
        : Array.isArray(v) ? v.map(x => (x !== null && typeof x === 'object' ? projectNested(x, s.selections) : x))
          : projectNested(v, s.selections);
    }
    return out;
  };
  // A relation edge holds a node: a Media that may be held in full elsewhere.
  const projectNested = (v, selections) => (v.id !== undefined && full.has(v.id) ? project({ ...full.get(v.id), ...v }, selections) : project(v, selections));

  const matches = args => {
    for (const k of Object.keys(args)) if (!MEDIA_ARGS.has(k)) throw new GraphqlError(400, `Unknown argument "${k}" on field "media".`);
    let ids = args.id !== undefined ? [args.id] : args.search !== undefined ? searches.get(args.search) ?? [] : [...full.keys()];
    if (args.idMal !== undefined) ids = ids.filter(id => record(id)?.idMal === args.idMal);
    let found = ids.map(record).filter(Boolean);
    if (args.type) found = found.filter(m => !m.type || m.type === args.type);
    if (args.format) found = found.filter(m => m.format === args.format);
    if (args.format_in) found = found.filter(m => args.format_in.includes(m.format));
    return found;
  };

  const root = s => {
    if (s.name === 'Media') {
      const [m] = matches(s.args);
      if (!m) throw new GraphqlError(404, 'Not Found.', s);
      if (!full.has(m.id)) throw new GraphqlError(500, `the fake AniList holds media ${m.id} only as a relation: capture it`, s);
      return project(m, s.selections ?? []);
    }
    if (s.name === 'Page') {
      const { page = 1, perPage = 50 } = s.args;
      const out = {};
      for (const sub of s.selections ?? []) {
        if (sub.name === 'media') {
          const found = matches(sub.args).slice((page - 1) * perPage, page * perPage);
          out[sub.alias ?? 'media'] = found.map(m => project(m, sub.selections ?? []));
        } else if (sub.name === 'pageInfo') {
          out[sub.alias ?? 'pageInfo'] = { total: 0, perPage, currentPage: page, lastPage: page, hasNextPage: false };
        } else throw new GraphqlError(400, `Cannot query field "${sub.name}" on type "Page".`, sub);
      }
      return out;
    }
    throw new GraphqlError(400, `Cannot query field "${s.name}" on type "Query".`, s);
  };

  const asked = [];
  const url = await listen(async (req, res) => {
    const chunks = [];
    try { for await (const c of req) chunks.push(c); } catch { return; }
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    let query, variables;
    try { ({ query, variables = {} } = JSON.parse(Buffer.concat(chunks).toString())); } catch { /* not JSON */ }
    asked.push({ query, variables });
    if (req.method !== 'POST' || typeof query !== 'string') return json(400, { errors: [{ message: 'Must provide query string.', status: 400 }], data: null });
    let selections;
    try { selections = parse(query, variables ?? {}); } catch (e) { return json(400, { errors: [{ message: e.message, status: 400 }], data: null }); }
    const data = {};
    for (const s of selections) {
      try { data[s.alias ?? s.name] = root(s); } catch (e) {
        if (!(e instanceof GraphqlError)) throw e;
        const error = { message: e.message, status: e.status, ...(e.at ? { locations: [{ line: e.at.line, column: e.at.column }] } : {}) };
        if (e.status === 404) return json(404, { errors: [error], data: { ...data, [s.alias ?? s.name]: null } });
        return json(e.status, { errors: [error], data: null });
      }
    }
    return json(200, { data });
  });
  const copy = (id, newId, fields = {}) => { full.set(newId, { ...full.get(id), id: newId, ...fields }); };
  const answerSearch = (search, ids) => {
    const before = searches.get(search);
    searches.set(search, ids);
    return () => { if (before) searches.set(search, before); else searches.delete(search); };
  };
  return { url, asked, copy, answerSearch };
}
