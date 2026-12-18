// The leak test's one way to look: every saved key and password in a test world is a marked word of its own, and an
// answer, a link or a log line is read for those words, however one is written. saved-secrets.mjs reads every settings
// route's answer with it, app-log.mjs a whole evening's answers, links and log, stream-links.mjs a list's links.

/** The ways a word is written: as it is, in an address, in a form, in JSON. (In base64 it is found by reading that.) */
const written = (word) => {
  const encoded = encodeURIComponent(word);
  return [...new Set([word, encoded, encoded.replace(/%../g, (hex) => hex.toLowerCase()), encoded.replace(/%20/g, '+'), JSON.stringify(word).slice(1, -1)])];
};

/** What the base64 pieces of a text say: a link's contents, a login's header. */
const unpacked = (text) => (text.match(/[\w+/-]{12,}/g) ?? []).map((piece) => Buffer.from(piece, 'base64').toString('utf8'));

/** A word where it stands alone, not as a piece of another. */
const alone = (form) => new RegExp(`(?<![\\p{L}\\p{N}])${form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u');

/** The names of the `marked` words (`{ name: word }`) that a text holds. A short word, such as a PIN, can be a piece of
 *  any number: it counts only where it stands alone. */
export function marksIn(text, marked) {
  const texts = [text, ...unpacked(text)];
  const holds = (form) => (form.length >= 8
    ? texts.some((t) => t.includes(form))
    : texts.some((t) => alone(form).test(t)));
  return Object.entries(marked).filter(([, word]) => written(word).some(holds)).map(([name]) => name);
}

/** All of an answer that can be read: where it was sent on to, if it was, its headers and its body. (The address a test
 *  asked is its own word, not the app's.) */
export const answerText = (response, body) => `${response.redirected ? response.url : ''}\n${JSON.stringify([...response.headers])}\n${body}`;
