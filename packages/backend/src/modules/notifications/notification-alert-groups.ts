/**
 * Alert grouping of a webhook (groupAlerts): notifications of one alert rule in one state (fired or resolved) that
 * reach the webhook close together go out as one message. The queue waits groupWaitSeconds after the newest of them,
 * at most ALERT_GROUP_MAX_WAIT_FACTOR times that after the first, then sends up to groupMaxAlerts alerts per message,
 * cut to what the receiver takes in one message. A group of one alert goes out exactly as without grouping.
 */

/** The longest a group waits after its first alert, as a multiple of the wait after its newest one. */
export const ALERT_GROUP_MAX_WAIT_FACTOR = 5;

/** Telegram sendMessage: text is 1-4096 characters after entities parsing. */
const TELEGRAM_TEXT_LIMIT = 4096;
/** Discord execute webhook: content up to 2000 characters, up to 10 embeds, 6000 characters of embed text in all. */
const DISCORD_CONTENT_LIMIT = 2000;
const DISCORD_EMBEDS_LIMIT = 10;
const DISCORD_EMBED_TEXT_LIMIT = 6000;
const DISCORD_HOSTS = new Set(['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com']);
/** Slack: up to 50 blocks in a message; Slack splits text longer than 4000 characters. */
const SLACK_BLOCKS_LIMIT = 50;
const SLACK_TEXT_LIMIT = 4000;

type Format = 'telegram' | 'discord' | 'slack' | 'json' | 'text';
type JsonObject = Record<string, unknown>;

/** How much longer a group waits, in ms; 0: send it now. Ages are of its oldest and newest alert. */
export function alertGroupWaitMs(waitSeconds: number, oldestAgeMs: number, newestAgeMs: number): number {
  const quietMs = waitSeconds * 1000;
  return Math.max(0, Math.min(quietMs - newestAgeMs, quietMs * ALERT_GROUP_MAX_WAIT_FACTOR - oldestAgeMs));
}

const isObject = (value: unknown): value is JsonObject => !!value && typeof value === 'object' && !Array.isArray(value);
const textLength = (value: unknown) => (typeof value === 'string' ? value.length : 0);

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** How the bodies join for this receiver; null when they cannot be joined, so they go one by one. */
function formatOf(url: string, bodies: readonly string[]): Format | null {
  const parsed = bodies.map((body) => {
    try {
      return JSON.parse(body) as unknown;
    } catch {
      return undefined;
    }
  });
  const objects = parsed.every(isObject) ? parsed : null;
  const host = hostOf(url);
  if (host === 'api.telegram.org') {
    const chat = JSON.stringify(objects?.[0]?.chat_id);
    return objects?.every((o) => typeof o.text === 'string' && JSON.stringify(o.chat_id) === chat) ? 'telegram' : null;
  }
  if (DISCORD_HOSTS.has(host)) {
    return objects?.every((o) => Array.isArray(o.embeds) || typeof o.content === 'string') ? 'discord' : null;
  }
  if (host === 'hooks.slack.com') {
    return objects?.every((o) => Array.isArray(o.blocks) || typeof o.text === 'string') ? 'slack' : null;
  }
  return parsed.every((value) => value !== undefined) ? 'json' : 'text';
}

/** Join two or more messages: a receiver's messages into one of its kind, any other JSON as an array, text by lines. */
function join(format: Format, bodies: readonly string[]): string {
  if (bodies.length === 1) return bodies[0]!;
  if (format === 'json') return `[${bodies.join(',')}]`;
  if (format === 'text') return bodies.join('\n\n');
  const all = bodies.map((body) => JSON.parse(body) as JsonObject);
  const merged: JsonObject = { ...all[0] };
  const texts = (key: string) =>
    all.map((o) => o[key]).filter((value): value is string => typeof value === 'string' && value.length > 0);
  const lists = (key: string) => all.flatMap((o) => (Array.isArray(o[key]) ? (o[key] as unknown[]) : []));
  if (format === 'telegram') return JSON.stringify({ ...merged, text: texts('text').join('\n\n') });
  const [textKey, listKey] = format === 'discord' ? ['content', 'embeds'] : ['text', 'blocks'];
  delete merged[textKey];
  delete merged[listKey];
  if (texts(textKey).length > 0) merged[textKey] = texts(textKey).join('\n');
  if (lists(listKey).length > 0) merged[listKey] = lists(listKey);
  return JSON.stringify(merged);
}

/** Whether a joined message is within what the receiver takes in one message. */
function fits(format: Format, body: string): boolean {
  if (format === 'json' || format === 'text') return true;
  const message = JSON.parse(body) as JsonObject;
  if (format === 'telegram') return textLength(message.text) <= TELEGRAM_TEXT_LIMIT;
  if (format === 'slack') {
    const blocks = Array.isArray(message.blocks) ? message.blocks.length : 0;
    return blocks <= SLACK_BLOCKS_LIMIT && textLength(message.text) <= SLACK_TEXT_LIMIT;
  }
  const embeds = (Array.isArray(message.embeds) ? message.embeds : []).filter(isObject);
  const embedText = embeds.reduce((sum, embed) => {
    const fields = (Array.isArray(embed.fields) ? embed.fields : []).filter(isObject);
    return (
      sum +
      textLength(embed.title) +
      textLength(embed.description) +
      textLength(isObject(embed.footer) ? embed.footer.text : undefined) +
      textLength(isObject(embed.author) ? embed.author.name : undefined) +
      fields.reduce((n, field) => n + textLength(field.name) + textLength(field.value), 0)
    );
  }, 0);
  return (
    textLength(message.content) <= DISCORD_CONTENT_LIMIT &&
    embeds.length <= DISCORD_EMBEDS_LIMIT &&
    embedText <= DISCORD_EMBED_TEXT_LIMIT
  );
}

/**
 * The messages a group goes out as, in order: each with up to maxAlerts alerts and within the receiver's limits. An
 * alert too long for one message by itself goes alone, as it would without grouping. Null: these bodies cannot be
 * joined for this receiver (a template that is not the receiver's message), so they go one by one.
 */
export function alertGroupMessages(
  url: string,
  bodies: readonly string[],
  maxAlerts: number
): Array<{ indices: number[]; body: string }> | null {
  const format = formatOf(url, bodies);
  if (!format) return null;
  const messages: Array<{ indices: number[]; body: string }> = [];
  let current: number[] = [];
  const bodiesOf = (indices: number[]) => indices.map((i) => bodies[i]!);
  for (let i = 0; i < bodies.length; i++) {
    const next = [...current, i];
    if (current.length === 0 || (next.length <= maxAlerts && fits(format, join(format, bodiesOf(next))))) {
      current = next;
      continue;
    }
    messages.push({ indices: current, body: join(format, bodiesOf(current)) });
    current = [i];
  }
  if (current.length > 0) messages.push({ indices: current, body: join(format, bodiesOf(current)) });
  return messages;
}
