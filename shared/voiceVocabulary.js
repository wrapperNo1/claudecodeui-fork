/**
 * Speech recognition often splits a name such as "CloudCLI" into "Cloud CLI" even when
 * the name is in its vocabulary. Rejoins those names in a transcript.
 *
 * Only vocabulary terms with a lower-to-upper case change inside a single word are
 * touched ("CloudCLI", "GitHub"); plain words like "Notion" or "Stash" are left alone,
 * because "notion" and "stash" are also ordinary words.
 *
 * Used by the browser for live dictation and by the server for recorded audio.
 *
 * @param {string} text
 * @param {readonly string[]} vocabulary
 * @returns {string}
 */
export function joinSplitTerms(text, vocabulary) {
  let result = text;
  for (const term of vocabulary) {
    const parts = /^[\p{L}\p{N}]+$/u.test(term) ? term.split(/(?<=\p{Ll})(?=\p{Lu})/u) : [];
    if (parts.length < 2) continue;
    const split = new RegExp(`(?<![\\p{L}\\p{N}])${parts.join('[ -]?')}(?![\\p{L}\\p{N}])`, 'giu');
    result = result.replace(split, term);
  }
  return result;
}
