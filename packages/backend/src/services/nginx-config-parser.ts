export type ConfigToken =
  | { type: 'statement' | 'blockOpen'; words: string[]; line: number }
  | { type: 'blockClose'; line: number };

export interface ParsedConfig {
  tokens: ConfigToken[];
  /** First lexical error. nginx stops reading there; this reader goes on, so nothing after it goes unchecked. */
  syntaxError: string | null;
}

function isNginxSpace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

export function statementKey(words: readonly string[]): string {
  return words.join('\u0000');
}

/** The argument nginx stores for a token: quotes removed, `\"`, `\'`, `\\`, `\t`, `\r` and `\n` unescaped. */
function unescapeWord(raw: string): string {
  let word = '';
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]!;
    const next = raw[index + 1];
    if (char === '\\' && next !== undefined) {
      if (next === '"' || next === "'" || next === '\\') {
        word += next;
        index++;
        continue;
      }
      const control = next === 't' ? '\t' : next === 'r' ? '\r' : next === 'n' ? '\n' : null;
      if (control) {
        word += control;
        index++;
        continue;
      }
    }
    word += char;
  }
  return word;
}

/**
 * Split config text into statements and blocks the way nginx reads it (ngx_conf_read_token): `#` starts a
 * comment and quotes start a string only at the beginning of a token, a backslash escapes the next character
 * inside and outside strings, and `${` stays part of a variable. A tokenizer that disagrees with nginx on any
 * of these would let a directive hide inside what it takes for a comment or a string. After a syntax error it
 * keeps reading: blanked Handlebars expressions leave statements nginx never sees in that form.
 */
export function parseNginxTokens(text: string): ParsedConfig {
  const tokens: ConfigToken[] = [];
  let words: string[] = [];
  let line = 1;
  let statementLine = 1;
  let start = 0;
  let lastSpace = true;
  let needSpace = false;
  let comment = false;
  let escaped = false;
  let doubleQuoted = false;
  let singleQuoted = false;
  let variable = false;

  const reset = () => {
    words = [];
    lastSpace = true;
    needSpace = false;
    variable = false;
  };
  const end = (type: 'statement' | 'blockOpen') => {
    tokens.push({ type, words, line: statementLine });
    reset();
  };
  let syntaxError: string | null = null;
  const error = (message: string) => {
    syntaxError ??= `${message} on line ${line}`;
  };

  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === '\n') {
      line++;
      comment = false;
    }
    if (comment) continue;
    if (escaped) {
      escaped = false;
      continue;
    }

    if (needSpace) {
      if (isNginxSpace(char)) {
        lastSpace = true;
        needSpace = false;
        continue;
      }
      if (char === ';') {
        end('statement');
        continue;
      }
      if (char === '{') {
        end('blockOpen');
        continue;
      }
      if (char !== ')') error(`Unexpected "${char}"`);
      lastSpace = true;
      needSpace = false;
    }

    if (lastSpace) {
      start = index;
      if (words.length === 0) statementLine = line;
      if (isNginxSpace(char)) continue;
      switch (char) {
        case ';':
        case '{':
          if (words.length === 0) error(`Unexpected "${char}"`);
          end(char === '{' ? 'blockOpen' : 'statement');
          continue;
        case '}':
          if (words.length !== 0) {
            error('Unexpected "}"');
            end('statement');
          }
          tokens.push({ type: 'blockClose', line });
          reset();
          continue;
        case '#':
          comment = true;
          continue;
        case '\\':
          escaped = true;
          lastSpace = false;
          continue;
        case '"':
          start = index + 1;
          doubleQuoted = true;
          lastSpace = false;
          continue;
        case "'":
          start = index + 1;
          singleQuoted = true;
          lastSpace = false;
          continue;
        case '$':
          variable = true;
          lastSpace = false;
          continue;
        default:
          lastSpace = false;
          continue;
      }
    }

    if (char === '{' && variable) continue;
    variable = false;
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '$') {
      variable = true;
      continue;
    }
    let found = false;
    if (doubleQuoted) {
      if (char === '"') {
        doubleQuoted = false;
        needSpace = true;
        found = true;
      }
    } else if (singleQuoted) {
      if (char === "'") {
        singleQuoted = false;
        needSpace = true;
        found = true;
      }
    } else if (isNginxSpace(char) || char === ';' || char === '{') {
      lastSpace = true;
      found = true;
    }
    if (!found) continue;
    words.push(unescapeWord(text.slice(start, index)));
    if (char === ';') end('statement');
    else if (char === '{') end('blockOpen');
  }

  if (words.length > 0 || !lastSpace) {
    error('Unexpected end of config, expecting ";" or "}"');
    if (!lastSpace && !needSpace) words.push(unescapeWord(text.slice(start)));
    end('statement');
  }
  return { tokens, syntaxError };
}
