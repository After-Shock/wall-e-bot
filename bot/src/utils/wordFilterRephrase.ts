/**
 * Offline, rule-based rephrase preview for AutoMod word-filter DMs.
 * Swaps common harsh words/phrases for calmer wording, masks any other blocked
 * terms with `[...]`, and guarantees the suggestion never matches the guild's
 * blocked-word list.
 */

export interface RephraseResult {
  text: string;
  /** True when the text is general guidance rather than a direct rewrite of the message. */
  isGuidance: boolean;
}

const PHRASE_SWAPS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bshut\s+the\s+fuck\s+up\b/gi, 'please stop'],
  [/\bwhat\s+the\s+fuck\b/gi, 'what on earth'],
  [/\bwhat\s+the\s+hell\b/gi, 'what on earth'],
  [/\bgo\s+fuck\s+yourself\b/gi, 'please leave me alone'],
  [/\bfuck\s+you\b/gi, "I'm really frustrated with you"],
  [/\bfuck\s+off\b/gi, 'please leave me alone'],
  [/\bfucked\s+up\b/gi, 'messed up'],
  [/\bfuck\s+up\b/gi, 'mess up'],
  [/\bfucking\s+hell\b/gi, 'oh no'],
  [/\bfucking\s+shit\b/gi, 'mess'],
  [/\bpiece\s+of\s+shit\b/gi, 'terrible thing'],
  [/\bfull\s+of\s+shit\b/gi, 'not being honest'],
  [/\bholy\s+shit\b/gi, 'whoa'],
  [/\bno\s+shit\b/gi, 'obviously'],
  [/\bpissed\s+off\b/gi, 'really frustrated'],
  [/\bpiss\s+off\b/gi, 'go away'],
  [/\bson\s+of\s+a\s+bitch\b/gi, 'oh no'],
  [/\bpain\s+in\s+the\s+ass\b/gi, 'pain in the neck'],
  [/\ban\s+asshole\b/gi, 'a jerk'],
  [/\ban\s+arsehole\b/gi, 'a jerk'],
  [/\bdumb\s+ass\b/gi, 'silly'],
];

const WORD_SWAPS: Readonly<Record<string, string>> = {
  fuck: 'heck',
  fucking: 'really',
  fuckin: 'really',
  fking: 'really',
  fkn: 'really',
  fucked: 'messed up',
  fucker: 'jerk',
  motherfucker: 'jerk',
  motherfucking: 'really',
  shit: 'stuff',
  shitty: 'terrible',
  shitting: 'kidding',
  bullshit: 'nonsense',
  bitch: 'jerk',
  bitching: 'complaining',
  bitchy: 'rude',
  asshole: 'jerk',
  arsehole: 'jerk',
  dumbass: 'silly',
  jackass: 'rude',
  smartass: 'sarcastic',
  bastard: 'jerk',
  dick: 'jerk',
  dickhead: 'jerk',
  prick: 'jerk',
  cunt: 'jerk',
  damn: 'darn',
  dammit: 'darn it',
  damnit: 'darn it',
  goddamn: 'really',
  goddamnit: 'darn it',
  crap: 'nonsense',
  crappy: 'bad',
  hell: 'heck',
  piss: 'annoy',
  pissed: 'frustrated',
  pissing: 'annoying',
  wtf: 'what on earth',
  stfu: 'please stop',
  gtfo: 'please leave',
  bs: 'nonsense',
  af: 'very',
  stupid: 'unhelpful',
  dumb: 'silly',
  idiotic: 'unreasonable',
  moronic: 'unreasonable',
  retarded: 'ridiculous',
  pathetic: 'disappointing',
  sucks: 'is frustrating',
  suck: 'be frustrating',
};

/** Build a RegExp matching a single blocked-word rule (whole-word, or prefix when ending in `*`). */
export function buildBlockedWordRegex(word: string, global = false): RegExp | null {
  const prefix = word.endsWith('*');
  const body = (prefix ? word.slice(0, -1) : word).trim();
  if (!body) return null;
  const escaped = body.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${escaped}${prefix ? '[\\p{L}\\p{N}]*' : '(?![\\p{L}\\p{N}])'}`,
    global ? 'giu' : 'iu',
  );
}

export function findBlockedWordMatch(content: string, word: string): string | null {
  const regex = buildBlockedWordRegex(word, false);
  return regex?.exec(content)?.[0] ?? null;
}

export function matchesBlockedWord(content: string, word: string): boolean {
  return findBlockedWordMatch(content, word) !== null;
}

/**
 * Find all distinct blocked words matched in `content`, preserving first-seen order.
 * Also returns the first matching rule string for mod logging.
 */
export function findAllBlockedWords(
  content: string,
  rules: readonly string[],
): { firstRule: string | null; caughtWords: string[] } {
  let firstRule: string | null = null;
  const seen = new Set<string>();
  const hits: Array<{ index: number; text: string }> = [];

  for (const rule of rules) {
    const regex = buildBlockedWordRegex(rule, true);
    if (!regex) continue;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      if (firstRule === null) firstRule = rule;
      hits.push({ index: match.index, text: match[0] });
    }
  }

  hits.sort((a, b) => a.index - b.index);
  const caughtWords: string[] = [];
  for (const hit of hits) {
    const key = hit.text.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      caughtWords.push(hit.text);
    }
  }

  return { firstRule, caughtWords };
}

function matchCasing(source: string, replacement: string): string {
  if (!source || !replacement) return replacement;
  // Don't lowercase replacements starting with "I'm" / "I "
  if (/^I(?:'|\s|$)/.test(replacement)) {
    if (source === source.toUpperCase() && source !== source.toLowerCase()) {
      return replacement.toUpperCase();
    }
    return replacement;
  }
  if (source === source.toUpperCase() && source !== source.toLowerCase()) {
    return replacement.toUpperCase();
  }
  if (source[0] === source[0].toUpperCase() && source[0] !== source[0].toLowerCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

function isAllowedByRules(text: string, rules: readonly string[]): boolean {
  return !rules.some(rule => matchesBlockedWord(text, rule));
}

function containsAnyBlockedWord(text: string, rules: readonly string[]): boolean {
  return rules.some(rule => matchesBlockedWord(text, rule));
}

function maskAllBlockedWords(text: string, rules: readonly string[]): string {
  let result = text;
  for (const rule of rules) {
    const regex = buildBlockedWordRegex(rule, true);
    if (regex) {
      result = result.replace(regex, '[...]');
    }
  }
  return result;
}

/**
 * Produce an offline rephrase suggestion for a filtered message.
 * Replaces known harsh phrases/words with calmer alternatives (when those alternatives
 * are themselves allowed by the server's filter), masks unknown blocked words with `[...]`,
 * and falls back to a constructive starter when masking would leave no real message.
 */
export function suggestWordFilterRephrase(
  originalMessage: string,
  rules: readonly string[],
  caughtWords: readonly string[],
): RephraseResult {
  let rephrased = originalMessage;

  // 1. Apply multi-word phrase swaps when the matched phrase actually contains a blocked word.
  for (const [pattern, replacement] of PHRASE_SWAPS) {
    if (!isAllowedByRules(replacement, rules)) continue;
    rephrased = rephrased.replace(pattern, matched => {
      if (!containsAnyBlockedWord(matched, rules)) return matched;
      return matchCasing(matched, replacement);
    });
  }

  // 2. Replace any remaining blocked words using the single-word map or `[...]`.
  for (const rule of rules) {
    const regex = buildBlockedWordRegex(rule, true);
    if (!regex) continue;
    rephrased = rephrased.replace(regex, matched => {
      const swap = WORD_SWAPS[matched.toLowerCase()];
      if (swap && isAllowedByRules(swap, rules)) {
        return matchCasing(matched, swap);
      }
      return '[...]';
    });
  }

  // 3. Final safety check: never suggest text that still triggers the server's word filter.
  if (containsAnyBlockedWord(rephrased, rules)) {
    rephrased = maskAllBlockedWords(originalMessage, rules);
  }

  // 4. If the result is only placeholder(s) and punctuation, offer a constructive starter instead.
  const withoutPlaceholders = rephrased.replace(/\[\.\.\.\]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
  if (!withoutPlaceholders) {
    const sample = caughtWords[0]?.replace(/`/g, "'");
    const label = sample ? ` without \`${sample}\`` : '';
    return {
      text: `Try saying what you meant${label} — for example: "I'm frustrated about [topic] because [reason]."`,
      isGuidance: true,
    };
  }

  return { text: rephrased, isGuidance: false };
}
