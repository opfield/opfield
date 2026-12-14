import { createChildLogger } from '@/lib/logger.js';
import { AppError } from '@/middleware/error-handler.js';

const logger = createChildLogger('RewriteSourceCheck');

/**
 * A route's rewrite sources are regular expressions nginx matches against every request URI of the route, in the
 * worker that serves every route of the node. A source is accepted when its matching time grows at most polynomially
 * with a small exponent: no repeated or optional part inside a repeated group, no repeated group of alternatives, no
 * backreference, recursion or conditional, and at most MAX_REWRITE_REPEATS repeated parts. nginx stops a match at
 * PCRE's match limit either way (pcre_jit on the node makes matches fast), so a stored source that is not accepted any
 * more still renders: it is reported, and refused only when it is saved again.
 *
 * Braces never reach nginx (the rewrite arguments are rendered without them), so `{n,m}` is literal text here.
 */
export const MAX_REWRITE_REPEATS = 6;

interface Frame {
  repeats: boolean;
  alternatives: boolean;
}

/** What a closed group or a single item before a quantifier contains. */
interface Item {
  repeats: boolean;
  alternatives: boolean;
}

const ATOM: Item = { repeats: false, alternatives: false };

/** The position after the character class that starts at `start` (`[`), or -1 when it does not end. */
function classEnd(source: string, start: number): number {
  let index = start + 1;
  if (source[index] === '^') index += 1;
  if (source[index] === ']') index += 1;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') index += 2;
    else if (source.startsWith('[:', index)) {
      const end = source.indexOf(':]', index + 2);
      index = end < 0 ? index + 1 : end + 2;
    } else if (char === ']') return index + 1;
    else index += 1;
  }
  return -1;
}

/**
 * Where the contents of the group that starts at `start` (`(`) begin, or a reason the source is not accepted. Inline
 * options without a group (`(?i)`) return `inline` with the position after them.
 */
function groupStart(source: string, start: number): { at: number } | { inline: number } | { problem: string } {
  const rest = source.slice(start);
  if (rest.startsWith('(*')) return { problem: 'uses a PCRE control verb' };
  if (!rest.startsWith('(?')) return { at: start + 1 };
  if (/^\(\?(?:P=|P>|&|R\)|[+-]?[0-9])/.test(rest)) return { problem: 'uses a backreference or recursion' };
  const options = /^\(\?[a-zA-Z^-]*\)/.exec(rest);
  if (options) return { inline: start + options[0].length };
  const plain = /^\(\?(?::|=|!|>|\||<=|<!)/.exec(rest);
  if (plain) return { at: start + plain[0].length };
  const named = /^\(\?(?:P?<[A-Za-z_][A-Za-z0-9_]*>|'[A-Za-z_][A-Za-z0-9_]*')/.exec(rest);
  if (named) return { at: start + named[0].length };
  const flags = /^\(\?[a-zA-Z^-]+:/.exec(rest);
  if (flags) return { at: start + flags[0].length };
  if (rest.startsWith('(?(')) return { problem: 'uses a conditional group' };
  return { problem: 'uses an unsupported group' };
}

/** Why the rewrite source is not accepted (null: it is). */
export function rewriteSourceProblem(source: string): string | null {
  const stack: Frame[] = [{ repeats: false, alternatives: false }];
  let last: Item | null = null;
  let repeats = 0;
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    const frame = stack[stack.length - 1]!;
    if (char === '\\') {
      const next = source[index + 1];
      if (next === undefined) return 'ends with an unfinished escape';
      if (/[1-9kg]/.test(next)) return 'uses a backreference';
      if (next === 'Q') {
        const end = source.indexOf('\\E', index + 2);
        index = end < 0 ? source.length : end + 2;
      } else {
        index += 2;
      }
      last = ATOM;
      continue;
    }
    if (char === '[') {
      const end = classEnd(source, index);
      if (end < 0) return 'has an unterminated character class';
      index = end;
      last = ATOM;
      continue;
    }
    if (char === '(') {
      const start = groupStart(source, index);
      if ('problem' in start) return start.problem;
      if ('inline' in start) {
        index = start.inline;
        continue;
      }
      stack.push({ repeats: false, alternatives: false });
      index = start.at;
      last = null;
      continue;
    }
    if (char === ')') {
      if (stack.length === 1) return 'has an unmatched parenthesis';
      stack.pop();
      const parent = stack[stack.length - 1]!;
      parent.repeats ||= frame.repeats;
      last = { repeats: frame.repeats, alternatives: frame.alternatives };
      index += 1;
      continue;
    }
    if (char === '|') {
      frame.alternatives = true;
      last = null;
      index += 1;
      continue;
    }
    if (char === '*' || char === '+' || char === '?') {
      if (last && char !== '?') {
        if (last.repeats) return 'repeats a part that repeats or is optional itself';
        if (last.alternatives) return 'repeats a group of alternatives';
        repeats += 1;
      }
      // An optional part makes a repeated group around it ambiguous too.
      if (last) frame.repeats = true;
      index += 1;
      // A lazy or possessive quantifier.
      if (source[index] === '?' || source[index] === '+') index += 1;
      last = null;
      continue;
    }
    last = ATOM;
    index += 1;
  }
  if (stack.length > 1) return 'has an unmatched parenthesis';
  if (repeats > MAX_REWRITE_REPEATS) return `repeats more than ${MAX_REWRITE_REPEATS} parts`;
  return null;
}

/**
 * Refuses a rewrite source that is not accepted (rewriteSourceProblem). Sources the route already had are not checked
 * again: a route keeps the rewrites it was saved with.
 */
export function assertBoundedRewriteSources(
  rewrites: ReadonlyArray<{ source: string }> | null | undefined,
  stored: ReadonlyArray<{ source: string }> | null | undefined = []
): void {
  const kept = new Set((stored ?? []).map((rewrite) => rewrite.source));
  for (const { source } of rewrites ?? []) {
    if (kept.has(source)) continue;
    const problem = rewriteSourceProblem(source);
    if (problem) {
      throw new AppError(
        400,
        'INVALID_REWRITE_SOURCE',
        `Rewrite source "${source.slice(0, 80)}" ${problem}. Use a simpler expression, such as a literal prefix with one capture: ^/old/(.*)$`
      );
    }
  }
}

const reported = new Set<string>();
const MAX_REPORTED = 1000;

/** Reports, once per process, the stored rewrite sources of a route that would not be accepted now. */
export function reportUnboundedRewriteSources(
  routeId: string,
  rewrites: ReadonlyArray<{ source: string }> | null | undefined
): void {
  for (const { source } of rewrites ?? []) {
    const key = `${routeId}\n${source}`;
    if (reported.has(key)) continue;
    const problem = rewriteSourceProblem(source);
    if (!problem) continue;
    if (reported.size >= MAX_REPORTED) reported.clear();
    reported.add(key);
    logger.warn('A rewrite source of the route would not be accepted if saved again; it still applies', {
      routeId,
      problem,
    });
  }
}
