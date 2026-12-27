import type { Context } from 'hono';
import type { EventBus } from '../runtime/event-bus.js';
import type { DurableEvent, EventMap } from '../core/types.js';

// Keyed by EventMap so adding or removing a runtime event type is a compile
// error here until the SSE subscription list is updated to match.
const SUBSCRIBED_EVENT_TYPES: Record<keyof EventMap, true> = {
  'run:started': true,
  'run:completed': true,
  'run:failed': true,
  'run:recovered': true,
  'step:started': true,
  'step:completed': true,
  'budget:warning': true,
  'budget:exceeded': true,
  'loop:detected': true,
  'heartbeat:failed': true,
  'heartbeat:fenced': true,
};

const ALL_EVENT_TYPES = Object.keys(SUBSCRIBED_EVENT_TYPES) as Array<keyof EventMap>;

/**
 * Copies only the listed keys. Tolerates a missing object so a malformed event
 * from untyped code is still streamed (without the field) instead of throwing
 * inside the SSE handler, where the error would silently drop the event.
 */
function pick<T extends object, K extends keyof T>(
  value: T | undefined,
  keys: readonly K[],
): Pick<T, K> | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const out = {} as Pick<T, K>;
  for (const key of keys) out[key] = value[key];
  return out;
}

/**
 * Allow-list projection of an event for the unauthenticated SSE stream.
 *
 * Structured, bounded metadata (ids, counters, costs, enums) is copied field by
 * field. Free-form content is never serialized: `config` (carries arbitrary
 * `metadata`), `result`, and `error` (message, stack, cause, and any enumerable
 * properties) are dropped, as is the internal fencing `generation`. Nested
 * objects are rebuilt from known keys so extra properties cannot ride along.
 */
function toSsePayload(event: DurableEvent): Record<string, unknown> {
  const base = {
    type: event.type,
    runId: event.runId,
    timestamp: event.timestamp,
  };

  switch (event.type) {
    case 'run:started':
    case 'heartbeat:failed':
    case 'heartbeat:fenced':
      return base;
    case 'run:completed':
      return { ...base, totals: pick(event.totals, ['cost', 'tokens', 'steps', 'recoveryCount']) };
    case 'run:failed':
      return { ...base, lastCompletedStep: event.lastCompletedStep };
    case 'run:recovered':
      return {
        ...base,
        recoveredFromStep: event.recoveredFromStep,
        totalStepsRecovered: event.totalStepsRecovered,
      };
    case 'step:started':
      return {
        ...base,
        stepId: event.stepId,
        nodeName: event.nodeName,
        sequence: event.sequence,
      };
    case 'step:completed':
      return {
        ...base,
        stepId: event.stepId,
        nodeName: event.nodeName,
        sequence: event.sequence,
        cost: pick(event.cost, ['inputTokens', 'outputTokens', 'costUsd']),
        durationMs: event.durationMs,
      };
    case 'budget:warning':
      return {
        ...base,
        currentCost: event.currentCost,
        budgetLimit: event.budgetLimit,
        percentUsed: event.percentUsed,
      };
    case 'budget:exceeded':
      return {
        ...base,
        currentCost: event.currentCost,
        budgetLimit: event.budgetLimit,
        action: event.action,
      };
    case 'loop:detected':
      return {
        ...base,
        loopType: event.loopType,
        detectedAtStep: event.detectedAtStep,
        repetitions: event.repetitions,
      };
    default: {
      // Compile-time exhaustiveness check. At runtime an unknown event (e.g.
      // emitted from untyped JS) still gets only the base fields.
      const unhandled: never = event;
      void unhandled;
      return base;
    }
  }
}

export function formatSseEvent(event: DurableEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(toSsePayload(event))}\n\n`;
}

export function createSseHandler(eventBus: EventBus | undefined) {
  return (c: Context) => {
    if (!eventBus) {
      return c.text('SSE requires an EventBus', 400);
    }

    const encoder = new TextEncoder();

    const stream = new ReadableStream({
      start(controller) {
        const handler = (event: DurableEvent) => {
          try {
            controller.enqueue(encoder.encode(formatSseEvent(event)));
          } catch {
            // Stream already closed
          }
        };

        for (const type of ALL_EVENT_TYPES) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          eventBus.on(type, handler as any);
        }

        c.req.raw.signal.addEventListener('abort', () => {
          for (const type of ALL_EVENT_TYPES) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            eventBus.off(type, handler as any);
          }
          try {
            controller.close();
          } catch {
            // Already closed
          }
        });
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    });
  };
}
