import { describe, expect, it } from 'vitest';
import type { User } from '@/types.js';
import { AIServiceCompaction } from './ai.service.compaction.js';
import { providerMessagesToClientMessages } from './ai.service.compaction-helpers.js';
import { createToolRoundStartEvent } from './ai.service.runtime-helpers.js';
import type { ChatMessage } from './ai.types.js';
import { contextHoldsOutsiderWrittenContent } from './ai-approval-policy.js';
import { compactedRuntimeMessages } from './ai-run-executor.shared.js';

function compactionService() {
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
      ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
      ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
    }),
    buildSystemPrompt: async () => 'system',
    getConversationDiscoveredToolsets: async () => [],
    buildModelTools: async () => [],
  });
  return { service, sessions, streams };
}

const compactUser = { id: 'user-1', scopes: [] } as unknown as User;

function compact(service: AIServiceCompaction, messages: ChatMessage[], trigger: 'auto' | 'manual' = 'auto') {
  return service.compactConversationContext(
    compactUser,
    messages,
    undefined,
    new AbortController().signal,
    trigger,
    undefined,
    'conversation-1',
    'high'
  );
}

// DFK, v2.13.3: auto-compaction at reasoning effort high failed with "Responses stream incomplete: max_output_tokens"
// because the reasoning used the whole summary budget, which was also the output limit.
describe('context compaction', () => {
  it('asks for minimum reasoning and leaves output room above the summary budget', async () => {
    const { service, sessions, streams } = compactionService();

    const messages: ChatMessage[] = Array.from({ length: 8 }, (_, index) => ({
      id: `m${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `${index} ${'context '.repeat(6_000)}`,
    }));
    const result = await compact(service, messages);

    expect(result.compacted).toBe(true);
    expect(sessions[0]).toMatchObject({ isCompaction: true, preferMinimumReasoning: true });
    const budget = Number(/Keep the summary under (\d+) tokens/.exec(String(streams[0].messages[1].content))?.[1]);
    expect(budget).toBeGreaterThanOrEqual(256);
    expect(streams[0].maxOutputTokens).toBeGreaterThanOrEqual(budget + 8_192);
  });
});

describe('approval after context compaction', () => {
  const filler = (index: number) => `${index} ${'context '.repeat(6_000)}`;
  /** A chat whose oldest turn called `readerName`; that turn is compacted, the last turn is kept. */
  const conversation = (readerName: string, readerArguments: Record<string, unknown> = {}): ChatMessage[] => [
    { id: 'm0', role: 'user', content: filler(0) },
    {
      id: 'm1',
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call-1', type: 'function', function: { name: readerName, arguments: JSON.stringify(readerArguments) } },
      ],
    },
    { id: 'm2', role: 'tool', tool_call_id: 'call-1', name: readerName, content: filler(2) },
    { id: 'm3', role: 'assistant', content: filler(3) },
    { id: 'm4', role: 'user', content: filler(4) },
    { id: 'm5', role: 'assistant', content: filler(5) },
    { id: 'm6', role: 'user', content: filler(6) },
    { id: 'm7', role: 'assistant', content: filler(7) },
  ];
  const providerMessagesOf = (messages: ChatMessage[]): Record<string, unknown>[] => [
    { role: 'system', content: 'system' },
    ...messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
    })),
  ];
  const outgoingCallGate = (providerMessages: Record<string, unknown>[]) =>
    createToolRoundStartEvent(
      'req-1',
      [{ id: 'c1', name: 'create_route', arguments: '{}', parsedArgs: {} }],
      'bypass-everything',
      providerMessages
    ).calls[0].gate;

  it('keeps asking before outgoing tools when the compacted messages read outsider-written text', async () => {
    const { service } = compactionService();
    const messages = conversation('get_audit_log');
    expect(outgoingCallGate(providerMessagesOf(messages))).toBe('approval');

    const result = await compact(service, messages);
    expect(result.compacted).toBe(true);
    expect(result.outsiderContentRead).toBe(true);
    const compacted = compactedRuntimeMessages(messages, result);
    // The call that read the text is gone from the context; only the summary is left of it.
    expect(
      compacted.some((message) => message.tool_calls?.some((call) => call.function.name === 'get_audit_log'))
    ).toBe(false);
    const providerMessages = providerMessagesOf(compacted);
    expect(contextHoldsOutsiderWrittenContent(providerMessages)).toBe(true);
    expect(outgoingCallGate(providerMessages)).toBe('approval');

    // A run that resumes after an approval rebuilds its context from these provider messages.
    const resumed = providerMessagesToClientMessages(providerMessages);
    expect(resumed[0]).toMatchObject({ role: 'system', compactMarker: true, hiddenSystemEvent: true });
    expect(outgoingCallGate(providerMessagesOf(resumed))).toBe('approval');
  });

  it('keeps asking after a second compaction that folds in the first summary', async () => {
    const { service } = compactionService();
    const first = compactedRuntimeMessages(
      conversation('manage_route', { operation: 'access_logs' }),
      await compact(service, conversation('manage_route', { operation: 'access_logs' }))
    );
    const marker = { ...first[0], id: 'marker-1' };
    const next: ChatMessage[] = [
      marker,
      { id: 'n1', role: 'user', content: filler(11) },
      { id: 'n2', role: 'assistant', content: filler(12) },
      { id: 'n3', role: 'user', content: filler(13) },
      { id: 'n4', role: 'assistant', content: filler(14) },
      { id: 'n5', role: 'user', content: filler(15) },
      { id: 'n6', role: 'assistant', content: filler(16) },
    ];
    const second = await compact(service, next);
    expect(second.compacted).toBe(true);
    expect(second.outsiderContentRead).toBe(true);
    expect(outgoingCallGate(providerMessagesOf(compactedRuntimeMessages(next, second)))).toBe('approval');
  });

  it('runs outgoing tools as before when the compacted messages held no outsider-written text', async () => {
    const { service } = compactionService();
    const messages = conversation('manage_route', { operation: 'get_config' });
    expect(outgoingCallGate(providerMessagesOf(messages))).toBe('immediate');

    const result = await compact(service, messages);
    expect(result.compacted).toBe(true);
    expect(result.outsiderContentRead).toBe(false);
    const providerMessages = providerMessagesOf(compactedRuntimeMessages(messages, result));
    expect(contextHoldsOutsiderWrittenContent(providerMessages)).toBe(false);
    expect(outgoingCallGate(providerMessages)).toBe('immediate');
    expect(outgoingCallGate(providerMessagesOf(providerMessagesToClientMessages(providerMessages)))).toBe('immediate');
  });
});
