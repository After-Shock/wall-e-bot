export interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface EmbedData {
  title?: string;
  description?: string;
  color?: number;
  url?: string;
  fields?: EmbedField[];
  author?: { name: string; icon_url?: string; url?: string };
  footer?: { text: string; icon_url?: string };
  thumbnail?: string;
  image?: string;
}

// String token: quoted string that handles escape sequences (including ) { } [ ] inside quotes)
const STR_TOK = '"(?:[^"\\\\]|\\\\.)*"';
// Matches either a double-quoted string (left untouched) or a Go raw backtick string literal
const STRING_OR_RAW_RE = new RegExp(`${STR_TOK}|\`[^\`]*\``, 'g');
// Bare value token: boolean or number
const BARE_TOK = '(?:true|false|-?\\d+(?:\\.\\d+)?)';
const PRINTF_ARG_TOK = `(?:${STR_TOK}|${BARE_TOK})`;
// One sdict KV pair: <ws> "key" <ws> value
const SDICT_KV = `(?:\\s+${STR_TOK}\\s+(?:${STR_TOK}|${BARE_TOK}))`;
// JSON object (string-aware, handles special chars inside strings)
const OBJ_TOK = `\\{(?:[^{}"']|${STR_TOK})*\\}`;
// JSON array (string-aware)
const ARR_TOK = `\\[(?:[^\\[\\]"']|${STR_TOK})*\\]`;

const JOINSTR_RE = new RegExp(`\\(joinStr\\s+(${STR_TOK})((?:\\s+${STR_TOK})*)\\s*\\)`, 'g');
const PRINTF_RE = new RegExp(`\\(printf\\s+(${STR_TOK})((?:\\s+${PRINTF_ARG_TOK})*)\\s*\\)`, 'g');
const PRINTF_ARG_RE = new RegExp(PRINTF_ARG_TOK, 'g');
const STR_RE = new RegExp(STR_TOK, 'g');
const SDICT_RE = new RegExp(`\\(sdict(${SDICT_KV}+)\\s*\\)`, 'g');
const SDICT_KV_RE = new RegExp(`"([^"]+)"\\s+(${STR_TOK}|${BARE_TOK})`, 'g');
const CSLICE_RE = new RegExp(`\\(cslice((?:\\s*${OBJ_TOK})+)\\s*\\)`, 'g');
const OBJ_RE = new RegExp(OBJ_TOK, 'g');
const PAIR_RE = new RegExp(`"([^"]+)"\\s+(${STR_TOK}|\\d+|true|false|${ARR_TOK}|${OBJ_TOK})`, 'g');

export function parseCembed(code: string): EmbedData | null {
  try {
    // Convert Go raw string literals (`...`) into JSON double-quoted strings first.
    // Matching double-quoted strings in the same pass keeps backticks inside "..."
    // (such as Discord inline code) intact.
    const normalized = code.replace(STRING_OR_RAW_RE, (match) =>
      match.startsWith('`')
        ? JSON.stringify(match.slice(1, -1).replace(/\r\n?/g, '\n'))
        : match,
    );

    const cembedMatch = normalized.match(/cembed\s+([\s\S]*?)(?:\n\s*\}\}|$)/);
    if (!cembedMatch) return null;
    let body = cembedMatch[1].trim();

    // Replace (joinStr "sep" "a" "b" ...) with the single joined string
    body = body.replace(JOINSTR_RE, (_match, sep, inner) => {
      const parts = (inner.match(STR_RE) ?? []).map((t: string) => JSON.parse(t) as string);
      return JSON.stringify(parts.join(JSON.parse(sep)));
    });

    // Replace (printf "fmt" arg1 arg2 ...) with the formatted string
    body = body.replace(PRINTF_RE, (_match, fmtToken, inner) => {
      const fmt = JSON.parse(fmtToken) as string;
      const args = (inner.match(PRINTF_ARG_RE) ?? []).map((t: string) => String(JSON.parse(t)));
      let idx = 0;
      const formatted = fmt.replace(/%(?:%|[+\-# 0]*(?:\d+)?(?:\.\d+)?[a-zA-Z])/g, (verb) => {
        if (verb === '%%') return '%';
        return idx < args.length ? args[idx++] : verb;
      });
      return JSON.stringify(formatted);
    });

    // Replace (sdict "k" v ...) with {"k": v, ...}
    // The explicit KV pattern means ) inside string values never terminates the match early
    body = body.replace(SDICT_RE, (_match, inner) => {
      const kvPairs: string[] = [];
      let kv: RegExpExecArray | null;
      SDICT_KV_RE.lastIndex = 0;
      while ((kv = SDICT_KV_RE.exec(inner)) !== null) {
        kvPairs.push(`"${kv[1]}": ${kv[2]}`);
      }
      return `{${kvPairs.join(', ')}}`;
    });

    // Replace (cslice {...} ...) with [{...}, ...]
    // String-aware object pattern so ) inside string values doesn't end the match early
    body = body.replace(CSLICE_RE, (_match, inner) => {
      const items = inner.trim().match(OBJ_RE) ?? [];
      return `[${items.join(', ')}]`;
    });

    // Extract top-level key-value pairs
    // String-aware array/object patterns so ] or } inside string values don't terminate early
    const jsonPairs: string[] = [];
    let m: RegExpExecArray | null;
    PAIR_RE.lastIndex = 0;
    while ((m = PAIR_RE.exec(body)) !== null) {
      jsonPairs.push(`"${m[1]}": ${m[2]}`);
    }

    if (jsonPairs.length === 0) return null;

    const parsed = JSON.parse(`{${jsonPairs.join(', ')}}`);

    if (parsed.fields && Array.isArray(parsed.fields)) {
      parsed.fields = parsed.fields.map((f: Record<string, unknown>) => ({
        name: String(f.name ?? ''),
        value: String(f.value ?? ''),
        inline: Boolean(f.inline ?? false),
      }));
    }

    return parsed as EmbedData;
  } catch {
    return null;
  }
}
