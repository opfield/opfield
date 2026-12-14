import { describe, expect, it } from 'vitest';
import { alertGroupMessages, alertGroupWaitMs } from './notification-alert-groups.js';

const TELEGRAM = 'https://api.telegram.org/bot123:abc/sendMessage';
const DISCORD = 'https://discord.com/api/webhooks/1/abc';
const SLACK = 'https://hooks.slack.com/services/T/B/x';
const OTHER = 'https://hooks.example.test/x';

const telegram = (text: string) => JSON.stringify({ chat_id: '-100', text, parse_mode: 'Markdown' });
const discord = (description: string) =>
  JSON.stringify({ embeds: [{ title: 'Node offline', description, color: 15158332 }] });
const sizes = (messages: ReturnType<typeof alertGroupMessages>) => messages?.map((m) => m.indices.length);

describe('alert group wait', () => {
  it('waits the set seconds after the newest alert', () => {
    expect(alertGroupWaitMs(3, 0, 0)).toBe(3000);
    expect(alertGroupWaitMs(3, 2000, 2000)).toBe(1000);
    expect(alertGroupWaitMs(3, 3000, 3000)).toBe(0);
  });

  it('starts the wait over with each new alert', () => {
    // The first alert is 2.5 s old, a new one just came: 3 s more.
    expect(alertGroupWaitMs(3, 2500, 0)).toBe(3000);
  });

  it('waits at most 5 times the wait after the first alert', () => {
    expect(alertGroupWaitMs(3, 14_000, 0)).toBe(1000);
    expect(alertGroupWaitMs(3, 15_000, 0)).toBe(0);
    expect(alertGroupWaitMs(60, 299_000, 0)).toBe(1000);
  });
});

describe('alert group messages', () => {
  it('sends a group of one alert unchanged', () => {
    for (const [url, body] of [
      [TELEGRAM, telegram('one')],
      [DISCORD, discord('one')],
      [OTHER, '{"m":"one"}'],
      [OTHER, 'plain one'],
    ] as const) {
      expect(alertGroupMessages(url, [body], 15)).toEqual([{ indices: [0], body }]);
    }
  });

  it('joins Telegram texts into one message and cuts it at 4096 characters', () => {
    const joined = alertGroupMessages(TELEGRAM, [telegram('a'), telegram('b')], 15)!;
    expect(joined).toHaveLength(1);
    expect(JSON.parse(joined[0]!.body)).toEqual({ chat_id: '-100', text: 'a\n\nb', parse_mode: 'Markdown' });

    // 2000 + 2 + 2000 = 4002 fits; a third does not.
    const long = alertGroupMessages(
      TELEGRAM,
      [1, 2, 3].map(() => telegram('x'.repeat(2000))),
      15
    )!;
    expect(sizes(long)).toEqual([2, 1]);
    for (const message of long) expect((JSON.parse(message.body).text as string).length).toBeLessThanOrEqual(4096);
  });

  it('cuts by the most alerts per message', () => {
    const bodies = Array.from({ length: 7 }, (_, i) => telegram(`alert ${i}`));
    expect(sizes(alertGroupMessages(TELEGRAM, bodies, 3))).toEqual([3, 3, 1]);
    expect(sizes(alertGroupMessages(OTHER, bodies, 50))).toEqual([7]);
  });

  it('joins Discord embeds, at most 10 per message and 6000 characters of embed text', () => {
    const short = alertGroupMessages(
      DISCORD,
      Array.from({ length: 12 }, () => discord('down')),
      50
    )!;
    expect(sizes(short)).toEqual([10, 2]);
    expect(JSON.parse(short[0]!.body).embeds).toHaveLength(10);

    // 12 + 2000 characters an embed: two fit in 6000, three do not.
    const long = alertGroupMessages(
      DISCORD,
      Array.from({ length: 4 }, () => discord('x'.repeat(2000))),
      50
    )!;
    expect(sizes(long)).toEqual([2, 2]);
  });

  it('joins Discord content up to 2000 characters', () => {
    const bodies = [1, 2, 3].map(() => JSON.stringify({ content: 'y'.repeat(900) }));
    const messages = alertGroupMessages(DISCORD, bodies, 15)!;
    expect(sizes(messages)).toEqual([2, 1]);
    expect(JSON.parse(messages[0]!.body).content).toBe(`${'y'.repeat(900)}\n${'y'.repeat(900)}`);
  });

  it('joins Slack blocks up to 50 per message', () => {
    const body = JSON.stringify({ blocks: Array.from({ length: 20 }, () => ({ type: 'divider' })) });
    expect(sizes(alertGroupMessages(SLACK, [body, body, body], 15))).toEqual([2, 1]);
  });

  it('sends other JSON as an array and text by lines', () => {
    expect(alertGroupMessages(OTHER, ['{"m":1}', '{"m":2}'], 15)).toEqual([
      { indices: [0, 1], body: '[{"m":1},{"m":2}]' },
    ]);
    expect(alertGroupMessages(OTHER, ['one', 'two'], 15)).toEqual([{ indices: [0, 1], body: 'one\n\ntwo' }]);
  });

  it('does not join messages that are not the receiver format', () => {
    expect(alertGroupMessages(DISCORD, ['plain text', 'more'], 15)).toBeNull();
    expect(alertGroupMessages(TELEGRAM, ['{"text":"a","chat_id":1}', '{"text":"b","chat_id":2}'], 15)).toBeNull();
  });
});
