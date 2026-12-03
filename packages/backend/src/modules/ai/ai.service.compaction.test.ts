import { describe, expect, it } from 'vitest';
import type { User } from '@/types.js';
import { AIServiceCompaction } from './ai.service.compaction.js';
import type { ChatMessage } from './ai.types.js';

// DFK, v2.13.3: auto-compaction at reasoning effort high failed with "Responses stream incomplete: max_output_tokens"
// because the reasoning used the whole summary budget, which was also the output limit.
describe('context compaction', () => {
  it('asks for minimum reasoning and leaves output room above the summary budget', async () => {
    const sessions: Array<Record<string, unknown>> = [];
    const streams: Array<{ messages: Record<string, unknown>[]; maxOutputTokens?: number }> = [];
    const service = Object.create(AIServiceCompaction.prototype) as AIServiceCompaction & Record<string, unknown>;
    Object.assign(service, {
      resolveProviderSession: async (_user: User, options: Record<string, unknown>) => {
        sessions.push(options);
        return {
          config: {},
          reasoningEffort: null,
          contextLimits: { maxInputTokens: 100_000, autoCompactTokenLimit: 90_000, outputReserveTokens: 8_000 },
          stream: async function* (
            messages: Record<string, unknown>[],
            _tools: unknown[],
            streamOptions?: { maxOutputTokens?: number }
          ) {
            streams.push({ messages, maxOutputTokens: streamOptions?.maxOutputTokens });
            yield { type: 'text_delta', content: 'Earlier the user deployed the app.' };
          },
        };
      },
      toProviderMessage: async (_user: User, message: ChatMessage) => ({
        role: message.role,
        content: message.content,
      }),
      buildSystemPrompt: async () => 'system',
      getConversationDiscoveredToolsets: async () => [],
      buildModelTools: async () => [],
    });

    const messages: ChatMessage[] = Array.from({ length: 8 }, (_, index) => ({
      id: `m${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `${index} ${'context '.repeat(6_000)}`,
    }));
    const result = await service.compactConversationContext(
      { id: 'user-1', scopes: [] } as unknown as User,
      messages,
      undefined,
      new AbortController().signal,
      'auto',
      undefined,
      'conversation-1',
      'high'
    );

    expect(result.compacted).toBe(true);
    expect(sessions[0]).toMatchObject({ isCompaction: true, preferMinimumReasoning: true });
    const budget = Number(/Keep the summary under (\d+) tokens/.exec(String(streams[0].messages[1].content))?.[1]);
    expect(budget).toBeGreaterThanOrEqual(256);
    expect(streams[0].maxOutputTokens).toBeGreaterThanOrEqual(budget + 8_192);
  });
});
