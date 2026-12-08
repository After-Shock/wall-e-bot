import { describe, expect, it } from '@jest/globals';
import { parseCembed } from '../../src/utils/parseCembed.js';

describe('parseCembed', () => {
  it('joins a joinStr description instead of dropping it', () => {
    const code = `{{ $e := cembed
    "title" "Rule 2"
    "description" (joinStr "\\n\\n"
        "<@123>"
        "**No piracy:**\\n> *\\"no 'where to watch' questions\\"*"
        "**Tread carefully.**"
    )
    "footer" (sdict "text" "Moderation")
}}`;
    expect(parseCembed(code)).toEqual({
      title: 'Rule 2',
      description: '<@123>\n\n**No piracy:**\n> *"no \'where to watch\' questions"*\n\n**Tread carefully.**',
      footer: { text: 'Moderation' },
    });
  });

  it('parses Go raw backtick string literals with newlines, quotes, and parens', () => {
    const code = [
      '{{ $embed := cembed',
      '    "title" "🚀 Getting Set Up on Sullyflix (sullyflix-com)"',
      '    "description" `**Invite Link:** https://example.com/signup?invite=CODE',
      '',
      '1️⃣ Open the **"Sullyflix ID"** email (Face ID or fingerprint).',
      '2️⃣ **Never use "Sign in with a password".**`',
      '    "color" 5793266',
      '}}',
      '{{ sendMessage nil $embed }}',
    ].join('\n');

    expect(parseCembed(code)).toEqual({
      title: '🚀 Getting Set Up on Sullyflix (sullyflix-com)',
      description: [
        '**Invite Link:** https://example.com/signup?invite=CODE',
        '',
        '1️⃣ Open the **"Sullyflix ID"** email (Face ID or fingerprint).',
        '2️⃣ **Never use "Sign in with a password".**',
      ].join('\n'),
      color: 5793266,
    });
  });

  it('parses raw backtick strings inside sdict fields, cslice, and joinStr', () => {
    const code = [
      '{{ $embed := cembed',
      '    "title" `Guide`',
      '    "description" (joinStr "\\n" `Line "1"` `Line 2`)',
      '    "fields" (cslice',
      '        (sdict "name" "Step 1" "value" `Use [this](https://example.com) and (confirm)',
      'Done!` "inline" false)',
      '    )',
      '}}',
    ].join('\n');

    expect(parseCembed(code)).toEqual({
      title: 'Guide',
      description: 'Line "1"\nLine 2',
      fields: [
        {
          name: 'Step 1',
          value: 'Use [this](https://example.com) and (confirm)\nDone!',
          inline: false,
        },
      ],
    });
  });

  it('preserves Discord inline-code backticks inside double-quoted strings', () => {
    const code = `{{ $embed := cembed
    "title" "Help"
    "description" "Run \`!help\` or \`!setup\` in chat"
}}`;

    expect(parseCembed(code)).toEqual({
      title: 'Help',
      description: 'Run `!help` or `!setup` in chat',
    });
  });

  it('normalizes CRLF and handles closing braces inside raw backtick strings', () => {
    const code = '{{ $embed := cembed\r\n    "title" "Test"\r\n    "description" `Line 1\r\n}}\r\nLine 2`\r\n    "color" 123\r\n}}';

    expect(parseCembed(code)).toEqual({
      title: 'Test',
      description: 'Line 1\n}}\nLine 2',
      color: 123,
    });
  });

  it('formats printf descriptions with strings, numbers, inline backticks, and escaped percent', () => {
    const code = `{{ $embed := cembed
    "title" "Setup (incubus-net)"
    "description" (printf "%s\\n\\n%s\\n100%% ready (%d)"
        "**Invite Code:** \`SERV-GW6A2-2FWYA\`"
        "Open the **\\"Sullyflix ID\\"** email."
        2026
    )
    "color" 15158332
}}
{{ sendMessage nil $embed }}`;

    expect(parseCembed(code)).toEqual({
      title: 'Setup (incubus-net)',
      description: '**Invite Code:** `SERV-GW6A2-2FWYA`\n\nOpen the **"Sullyflix ID"** email.\n100% ready (2026)',
      color: 15158332,
    });
  });
});
