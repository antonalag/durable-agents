import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { SqliteJournalStore } from '../../src/stores/sqlite.js';
import { startDashboard, type DashboardServer } from '../../src/dashboard/index.js';
import { EventBus } from '../../src/runtime/event-bus.js';
import { DurableError } from '../../src/errors.js';
import type { DurableEvent, EventMap } from '../../src/core/types.js';
import { getFreePort } from './net-helpers.js';

const timestamp = new Date('2026-01-02T03:04:05.000Z');
const iso = timestamp.toISOString();
const runId = 'run-sse-1';
const SECRET = 'SECRET';

function errorWithEnumerableDetails(message: string): Error {
  // Provider SDK errors commonly carry request/response bodies as enumerable
  // own properties, which plain JSON.stringify would serialize.
  return Object.assign(new Error(message), {
    requestBody: `${SECRET}-request-body`,
    response: { body: `${SECRET}-response-body` },
  });
}

const events: DurableEvent[] = [
  {
    type: 'run:started',
    timestamp,
    runId,
    config: {
      name: 'wf',
      budget: { maxCostUsd: 5 },
      metadata: { apiKey: `${SECRET}-api-key`, nested: { deep: { prompt: `${SECRET}-nested-prompt` } } },
    },
  },
  {
    type: 'run:completed',
    timestamp,
    runId,
    result: { answer: `${SECRET}-result`, nested: { deep: `${SECRET}-nested-result` } },
    totals: Object.assign(
      { cost: 1.25, tokens: 300, steps: 3, recoveryCount: 1 },
      { extra: `${SECRET}-extra-totals` },
    ),
  },
  {
    type: 'run:failed',
    timestamp,
    runId,
    error: new DurableError('STORE_ERROR', `${SECRET}-durable-message`, {
      cause: errorWithEnumerableDetails(`${SECRET}-cause-message`),
    }),
    lastCompletedStep: 2,
  },
  { type: 'run:recovered', timestamp, runId, recoveredFromStep: 2, totalStepsRecovered: 3 },
  { type: 'step:started', timestamp, runId, stepId: 'step-1', nodeName: 'search', sequence: 0 },
  {
    type: 'step:completed',
    timestamp,
    runId,
    stepId: 'step-1',
    nodeName: 'search',
    sequence: 0,
    cost: Object.assign({ inputTokens: 10, outputTokens: 20, costUsd: 0.01 }, { raw: `${SECRET}-raw-usage` }),
    durationMs: 42,
  },
  { type: 'budget:warning', timestamp, runId, currentCost: 4, budgetLimit: 5, percentUsed: 0.8 },
  { type: 'budget:exceeded', timestamp, runId, currentCost: 6, budgetLimit: 5, action: 'graceful_stop' },
  { type: 'loop:detected', timestamp, runId, loopType: 'same_tool', detectedAtStep: 7, repetitions: 3 },
  { type: 'heartbeat:failed', timestamp, runId, error: errorWithEnumerableDetails(`${SECRET}-heartbeat-message`) },
  { type: 'heartbeat:fenced', timestamp, runId, generation: 9 },
];

const expected: { [K in keyof EventMap]: Record<string, unknown> } = {
  'run:started': { type: 'run:started', runId, timestamp: iso },
  'run:completed': {
    type: 'run:completed',
    runId,
    timestamp: iso,
    totals: { cost: 1.25, tokens: 300, steps: 3, recoveryCount: 1 },
  },
  'run:failed': { type: 'run:failed', runId, timestamp: iso, lastCompletedStep: 2 },
  'run:recovered': { type: 'run:recovered', runId, timestamp: iso, recoveredFromStep: 2, totalStepsRecovered: 3 },
  'step:started': { type: 'step:started', runId, timestamp: iso, stepId: 'step-1', nodeName: 'search', sequence: 0 },
  'step:completed': {
    type: 'step:completed',
    runId,
    timestamp: iso,
    stepId: 'step-1',
    nodeName: 'search',
    sequence: 0,
    cost: { inputTokens: 10, outputTokens: 20, costUsd: 0.01 },
    durationMs: 42,
  },
  'budget:warning': { type: 'budget:warning', runId, timestamp: iso, currentCost: 4, budgetLimit: 5, percentUsed: 0.8 },
  'budget:exceeded': {
    type: 'budget:exceeded',
    runId,
    timestamp: iso,
    currentCost: 6,
    budgetLimit: 5,
    action: 'graceful_stop',
  },
  'loop:detected': {
    type: 'loop:detected',
    runId,
    timestamp: iso,
    loopType: 'same_tool',
    detectedAtStep: 7,
    repetitions: 3,
  },
  'heartbeat:failed': { type: 'heartbeat:failed', runId, timestamp: iso },
  'heartbeat:fenced': { type: 'heartbeat:fenced', runId, timestamp: iso },
};

interface SseMessage {
  event: string;
  data: Record<string, unknown>;
}

describe('SSE stream payloads', () => {
  let store: SqliteJournalStore;
  let server: DashboardServer;
  let raw = '';
  let messages: SseMessage[] = [];

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    store = new SqliteJournalStore(':memory:');
    const eventBus = new EventBus();
    const subscribe = vi.spyOn(eventBus, 'on');
    const port = await getFreePort();
    server = await startDashboard({ store, port, eventBus });

    const controller = new AbortController();
    const response = fetch(`http://127.0.0.1:${port}/events`, { signal: controller.signal });

    // Emit only once the handler has subscribed to every event type.
    await vi.waitFor(() => expect(subscribe.mock.calls.length).toBe(Object.keys(expected).length));
    for (const event of events) {
      eventBus.emit(event.type, event as never);
    }

    const res = await response;
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    while (raw.split('\n\n').length - 1 < events.length) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
    }
    controller.abort();

    messages = raw
      .split('\n\n')
      .filter((block) => block.trim().length > 0)
      .map((block) => {
        const event = /^event: (.*)$/m.exec(block)?.[1] ?? '';
        const data = /^data: (.*)$/m.exec(block)?.[1] ?? 'null';
        return { event, data: JSON.parse(data) as Record<string, unknown> };
      });
  });

  afterAll(async () => {
    await server?.close();
    store?.close();
    vi.restoreAllMocks();
  });

  it('delivers one message per emitted event, in order, with the event name preserved', () => {
    expect(messages.map((m) => m.event)).toEqual(events.map((e) => e.type));
  });

  it.each(Object.entries(expected))('projects %s to exactly the allow-listed fields', (type, payload) => {
    const message = messages.find((m) => m.event === type);
    expect(message?.data).toEqual(payload);
  });

  it('never serializes config, result, error, generation, or arbitrary metadata keys', () => {
    for (const { data } of messages) {
      for (const key of ['config', 'result', 'error', 'generation', 'metadata']) {
        expect(data).not.toHaveProperty(key);
      }
    }
  });

  it('leaks no error messages, causes, stacks, enumerable error details, or nested metadata', () => {
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain('stack');
    expect(raw).not.toContain('cause');
    expect(raw).not.toContain('STORE_ERROR');
    expect(raw).not.toMatch(/\bat .+:\d+:\d+/);
  });
});
