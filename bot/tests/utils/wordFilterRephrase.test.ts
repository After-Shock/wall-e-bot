import { describe, expect, it } from '@jest/globals';
import {
  findAllBlockedWords,
  matchesBlockedWord,
  suggestWordFilterRephrase,
} from '../../src/utils/wordFilterRephrase.js';

describe('wordFilterRephrase', () => {
  it('swaps common profanity and preserves casing', () => {
    const rules = ['fuck*', 'bullshit'];

    expect(suggestWordFilterRephrase('This update is fucking terrible', rules, ['fucking'])).toEqual({
      text: 'This update is really terrible',
      isGuidance: false,
    });
    expect(suggestWordFilterRephrase('This is FUCKING terrible', rules, ['FUCKING'])).toEqual({
      text: 'This is REALLY terrible',
      isGuidance: false,
    });
    expect(suggestWordFilterRephrase('Bullshit claim', rules, ['Bullshit'])).toEqual({
      text: 'Nonsense claim',
      isGuidance: false,
    });
  });

  it('rewrites multi-word phrases cleanly when they contain a blocked word', () => {
    expect(suggestWordFilterRephrase('What the fuck is going on?', ['fuck'], ['fuck'])).toEqual({
      text: 'What on earth is going on?',
      isGuidance: false,
    });
    expect(suggestWordFilterRephrase('Shut the fuck up already', ['fuck'], ['fuck'])).toEqual({
      text: 'Please stop already',
      isGuidance: false,
    });
    expect(suggestWordFilterRephrase('Stop being an asshole', ['asshole'], ['asshole'])).toEqual({
      text: 'Stop being a jerk',
      isGuidance: false,
    });
  });

  it('masks unknown blocked words in longer sentences with [...]', () => {
    expect(suggestWordFilterRephrase('I hate customslur in this chat', ['customslur'], ['customslur'])).toEqual({
      text: 'I hate [...] in this chat',
      isGuidance: false,
    });
  });

  it('returns constructive guidance when the whole message is a single unknown blocked word', () => {
    const result = suggestWordFilterRephrase('customslur!', ['customslur'], ['customslur']);
    expect(result.isGuidance).toBe(true);
    expect(result.text).toContain('`customslur`');
  });

  it('never suggests a replacement that is itself blocked by the guild word list', () => {
    const rules = ['fuck', 'heck'];
    const result = suggestWordFilterRephrase('what the fuck?!', rules, ['fuck']);
    // "what on earth" does not contain heck/fuck, so it's allowed:
    expect(result.text).toBe('what on earth?!');

    const single = suggestWordFilterRephrase('oh fuck this', rules, ['fuck']);
    expect(rules.some(rule => matchesBlockedWord(single.text, rule))).toBe(false);
    expect(single.text).toBe('oh [...] this');
  });

  it('finds all distinct caught words in order of appearance', () => {
    const result = findAllBlockedWords('this shit is fucking shit', ['fuck*', 'shit']);
    expect(result.firstRule).toBe('fuck*');
    expect(result.caughtWords).toEqual(['shit', 'fucking']);
  });
});
