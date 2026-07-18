import React, {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
} from "react";
import {
  buildResumeArray,
  InterruptSchema,
  isInterruptExpired,
  randomUUID,
} from "@ag-ui/client";
import type { Interrupt, Message, RunAgentResult } from "@ag-ui/client";
import { useCopilotKit } from "../context";
import { useAgent } from "./use-agent";
import type {
  InterruptEvent,
  InterruptRenderProps,
  InterruptHandlerProps,
  InterruptResolveFn,
  InterruptCancelFn,
} from "../types/interrupt";

export type {
  InterruptEvent,
  InterruptRenderProps,
  InterruptHandlerProps,
  InterruptResolveFn,
  InterruptCancelFn,
  Interrupt,
};

const INTERRUPT_EVENT_NAME = "on_interrupt";

/** Internal accumulator response shape consumed by buildResumeArray. */
type ResumeResponse =
  | { status: "resolved"; payload?: unknown }
  | { status: "cancelled" };

type ActiveAgent = ReturnType<typeof useAgent>["agent"];
type ActiveCopilotKit = ReturnType<typeof useCopilotKit>["copilotkit"];

interface PendingInterruptOwner {
  generation: number;
  agent: ActiveAgent;
  copilotkit: ActiveCopilotKit;
}

/**
 * Normalized pending interrupt. `legacy` carries the custom-event payload;
 * `standard` carries the AG-UI `outcome:"interrupt"` interrupts array.
 */
type PendingInterrupt =
  | (PendingInterruptOwner & { kind: "legacy"; event: InterruptEvent })
  | (PendingInterruptOwner & { kind: "standard"; interrupts: Interrupt[] });

type InterruptHandlerFn<TValue, TResult, THandlerResult> = (
  props: InterruptHandlerProps<TValue, TResult>,
) => THandlerResult | PromiseLike<THandlerResult>;

type InterruptResultFromHandler<THandler> = THandler extends (
  ...args: never[]
) => infer TResult
  ? TResult extends PromiseLike<infer TResolved>
    ? TResolved | null
    : TResult | null
  : null;

type InterruptResult<TValue, TResult, THandlerResult> =
  InterruptResultFromHandler<
    InterruptHandlerFn<TValue, TResult, THandlerResult>
  >;

type InterruptRenderInChat = boolean | undefined;

type UseInterruptReturn<TRenderInChat extends InterruptRenderInChat> =
  TRenderInChat extends false
    ? React.ReactElement | null
    : TRenderInChat extends true | undefined
      ? void
      : React.ReactElement | null | void;

const NO_STANDARD_INTERRUPT_SET = Symbol("no-standard-interrupt-set");

function emptyResponses(): Record<string, ResumeResponse> {
  return Object.create(null) as Record<string, ResumeResponse>;
}

function cloneResponses(
  responses: Record<string, ResumeResponse>,
): Record<string, ResumeResponse> {
  return Object.assign(emptyResponses(), responses);
}

/** Validate untrusted runtime input before it can reach user render/handler code. */
function parseInterruptSet(value: unknown): Interrupt[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("the interrupt set must be a non-empty array");
  }

  const ids = new Set<string>();
  return value.map((candidate, index) => {
    const parsed = InterruptSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new Error(
        `interrupt entry ${index} is malformed: ${parsed.error.message}`,
      );
    }
    if (parsed.data.id.trim().length === 0) {
      throw new Error(`interrupt entry ${index} has an empty id`);
    }
    if (ids.has(parsed.data.id)) {
      throw new Error(`interrupt id "${parsed.data.id}" is duplicated`);
    }
    ids.add(parsed.data.id);
    return parsed.data;
  });
}

export function isPromiseLike<TValue>(
  value: TValue | PromiseLike<TValue>,
): value is PromiseLike<TValue> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof Reflect.get(value, "then") === "function"
  );
}

/** Derive the legacy-compatible `event` for any pending interrupt. */
function toLegacyEvent(pending: PendingInterrupt): InterruptEvent {
  if (pending.kind === "legacy") return pending.event;
  return { name: INTERRUPT_EVENT_NAME, value: pending.interrupts[0] };
}

/**
 * Configuration options for `useInterrupt`.
 */
interface UseInterruptConfigBase<
  TValue = unknown,
  TResult = unknown,
  THandlerResult = never,
> {
  /**
   * Render function for the interrupt UI.
   *
   * Receives both the standard `interrupt`/`interrupts` and the legacy `event`.
   * Call `resolve(payload)` to resume with user input, or `cancel()` to cancel.
   */
  render: (
    props: InterruptRenderProps<
      TValue,
      InterruptResult<TValue, TResult, THandlerResult>,
      TResult
    >,
  ) => React.ReactElement;
  /**
   * Optional pre-render handler invoked when an interrupt is received.
   * Return a sync or async value to expose as `result` in `render`.
   * Rejecting/throwing falls back to `result = null`.
   */
  handler?: InterruptHandlerFn<TValue, TResult, THandlerResult>;
  /**
   * Optional predicate to filter which interrupts this hook handles.
   * Receives the legacy-compatible event (for standard interrupts, `value` is
   * the primary `Interrupt`). Return `false` to ignore.
   */
  enabled?: (event: InterruptEvent<TValue>) => boolean;
  /** Optional agent id. Defaults to the current configured chat agent. */
  agentId?: string;
}

export interface UseInterruptInChatConfig<
  TValue = unknown,
  TResult = unknown,
  THandlerResult = never,
> extends UseInterruptConfigBase<TValue, TResult, THandlerResult> {
  /** When true (default), the interrupt UI renders inside `<CopilotChat>` automatically. */
  renderInChat?: true;
}

export interface UseInterruptExternalConfig<
  TValue = unknown,
  TResult = unknown,
  THandlerResult = never,
> extends UseInterruptConfigBase<TValue, TResult, THandlerResult> {
  /** When false, the hook returns the interrupt element so you can place it yourself. */
  renderInChat: false;
}

export interface UseInterruptDynamicConfig<
  TValue = unknown,
  TResult = unknown,
  THandlerResult = never,
> extends UseInterruptConfigBase<TValue, TResult, THandlerResult> {
  /** Dynamic boolean mode. When non-literal, return type is a union. */
  renderInChat: boolean;
}

export type UseInterruptConfig<
  TValue = unknown,
  TResult = unknown,
  TRenderInChat extends InterruptRenderInChat = undefined,
  THandlerResult = never,
> = UseInterruptConfigBase<TValue, TResult, THandlerResult> & {
  /** When true (default), the interrupt UI renders inside `<CopilotChat>` automatically. */
  renderInChat?: TRenderInChat;
};

/**
 * Handles agent interrupts with optional filtering, preprocessing, and resume behavior.
 *
 * Supports both the AG-UI standard interrupt flow (`RUN_FINISHED` with
 * `outcome.type === "interrupt"`) and the legacy custom-event flow
 * (`on_interrupt`). For standard interrupts, `render` receives `interrupt`
 * (the primary one) and `interrupts` (the full open set); call `resolve(payload)`
 * to resume or `cancel()` to cancel. When multiple interrupts are open, pass
 * their IDs explicitly. Each ID can be addressed once, and only the complete
 * response set submits one spec `resume` array via `copilotkit.runAgent`.
 *
 * - `renderInChat: true` (default): the element is published into `<CopilotChat>`; returns `void`.
 * - `renderInChat: false`: the hook returns the interrupt element for manual placement.
 *
 * @example
 * ```tsx
 * type ApprovalDecision = Readonly<{ approved: boolean }>;
 *
 * useInterrupt<ApprovalDecision>({
 *   render: ({ interrupt, resolve, cancel }) => (
 *     <div>
 *       <p>{interrupt?.message}</p>
 *       <button
 *         onClick={() =>
 *           interrupt && resolve({ approved: true }, interrupt.id)
 *         }
 *       >
 *         Approve
 *       </button>
 *       <button onClick={() => cancel()}>Cancel</button>
 *     </div>
 *   ),
 * });
 * ```
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export function useInterrupt<
  TResult = unknown,
  TRenderInChat extends InterruptRenderInChat = undefined,
  THandlerResult = unknown,
>(
  config: UseInterruptConfig<any, TResult, TRenderInChat, THandlerResult>,
): UseInterruptReturn<TRenderInChat> {
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const { copilotkit } = useCopilotKit();
  const { agent } = useAgent({ agentId: config.agentId });
  const [pending, setPending] = useState<PendingInterrupt | null>(null);
  const pendingRef = useRef<PendingInterrupt | null>(null);
  const generationRef = useRef(0);
  const [handlerResult, setHandlerResult] =
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useState<InterruptResult<any, TResult, THandlerResult>>(null);

  // Accumulated per-interrupt responses for the current standard interrupt set.
  const responsesRef = useRef<Record<string, ResumeResponse>>(emptyResponses());
  const resumeSubmittedRef = useRef(false);

  const invalidatePending = useCallback((updateReactState = true) => {
    generationRef.current += 1;
    responsesRef.current = emptyResponses();
    resumeSubmittedRef.current = false;
    pendingRef.current = null;
    if (updateReactState) setPending(null);
  }, []);

  useEffect(() => {
    let localLegacy: InterruptEvent | null = null;
    let localStandard: unknown | typeof NO_STANDARD_INTERRUPT_SET =
      NO_STANDARD_INTERRUPT_SET;

    // A new agent subscription owns a new generation, even if React has not
    // rendered anything from it yet. Controls captured from the prior owner
    // must never address this subscription's interrupts.
    invalidatePending();

    const subscription = agent.subscribe({
      onCustomEvent: ({ event }) => {
        if (event.name === INTERRUPT_EVENT_NAME) {
          localLegacy = { name: event.name, value: event.value };
        }
      },
      onRunFinishedEvent: (params) => {
        if (params.outcome === "interrupt") {
          localStandard = params.interrupts;
        }
      },
      onRunStartedEvent: () => {
        localLegacy = null;
        localStandard = NO_STANDARD_INTERRUPT_SET;
        invalidatePending();
      },
      onRunFinalized: () => {
        // Standard wins if both somehow appear for one run.
        if (localStandard !== NO_STANDARD_INTERRUPT_SET) {
          try {
            const interrupts = parseInterruptSet(localStandard);
            const nextPending: PendingInterrupt = {
              kind: "standard",
              interrupts,
              generation: generationRef.current + 1,
              agent,
              copilotkit,
            };
            generationRef.current = nextPending.generation;
            responsesRef.current = emptyResponses();
            resumeSubmittedRef.current = false;
            pendingRef.current = nextPending;
            setPending(nextPending);
          } catch (error) {
            console.error(
              "[CopilotKit] useInterrupt: rejected invalid interrupt set.",
              error instanceof Error ? error : new Error(String(error)),
            );
            invalidatePending();
          }
        } else if (localLegacy) {
          const nextPending: PendingInterrupt = {
            kind: "legacy",
            event: localLegacy,
            generation: generationRef.current + 1,
            agent,
            copilotkit,
          };
          generationRef.current = nextPending.generation;
          responsesRef.current = emptyResponses();
          resumeSubmittedRef.current = false;
          pendingRef.current = nextPending;
          setPending(nextPending);
        }
        localLegacy = null;
        localStandard = NO_STANDARD_INTERRUPT_SET;
      },
      onRunFailed: () => {
        localLegacy = null;
        localStandard = NO_STANDARD_INTERRUPT_SET;
        invalidatePending();
      },
    });

    return () => {
      // Do not call setState from cleanup: it also runs during unmount. The
      // generation/ref invalidation is enough to reject every captured action.
      invalidatePending(false);
      subscription.unsubscribe();
    };
  }, [agent, copilotkit, invalidatePending]);

  const getPendingForGeneration = useCallback((generation: number) => {
    const current = pendingRef.current;
    if (!current || current.generation !== generation) {
      throw new Error(
        "[CopilotKit] useInterrupt: stale interrupt controls cannot address a newer interrupt generation.",
      );
    }
    return current;
  }, []);

  // Submit the accumulated standard responses once all open interrupts are
  // addressed; otherwise return void and keep waiting. Every fallible step is
  // inside one transaction so the same generation can retry after a failure.
  const submitStandardIfComplete = useCallback(
    async (
      current: Extract<PendingInterrupt, { kind: "standard" }>,
      previousResponses: Record<string, ResumeResponse>,
    ): Promise<RunAgentResult | void> => {
      const allAddressed = current.interrupts.every(
        (interrupt) => responsesRef.current[interrupt.id],
      );
      if (!allAddressed) return;

      if (resumeSubmittedRef.current) {
        throw new Error(
          "[CopilotKit] useInterrupt: the resume for this interrupt set was already submitted.",
        );
      }

      const expired = current.interrupts.find((interrupt) =>
        isInterruptExpired(interrupt),
      );
      if (expired) {
        console.error(
          `[CopilotKit] useInterrupt: interrupt ${expired.id} expired at ${expired.expiresAt}; not resuming.`,
        );
        if (pendingRef.current?.generation === current.generation) {
          invalidatePending();
        }
        return;
      }

      let toolMessageIds: Set<string> | null = null;
      try {
        const resume = buildResumeArray(
          current.interrupts,
          responsesRef.current,
        );

        // Precompute every message before mutating the agent. This makes JSON
        // serialization and ID-generation failures fully retryable.
        const toolMessages: Message[] = [];
        for (const interrupt of current.interrupts) {
          if (!interrupt.toolCallId) continue;
          const response = responsesRef.current[interrupt.id];
          const content =
            response.status === "cancelled"
              ? { status: "cancelled" }
              : (response.payload ?? { status: "resolved" });
          const serialized = JSON.stringify(content);
          if (serialized === undefined) {
            throw new Error(
              `[CopilotKit] useInterrupt: response for interrupt ${interrupt.id} is not JSON-serializable.`,
            );
          }
          toolMessages.push({
            id: randomUUID(),
            role: "tool",
            toolCallId: interrupt.toolCallId,
            content: serialized,
          } as Message);
        }
        toolMessageIds = new Set(toolMessages.map((message) => message.id));

        resumeSubmittedRef.current = true;
        for (const message of toolMessages) {
          current.agent.addMessage(message);
        }
        return await current.copilotkit.runAgent({
          agent: current.agent,
          resume,
        });
      } catch (err) {
        const rollbackMessageIds = toolMessageIds;
        let messageRollbackFailed = false;
        let messageRollbackError: unknown;
        if (rollbackMessageIds && rollbackMessageIds.size > 0) {
          try {
            current.agent.setMessages(
              current.agent.messages.filter(
                (message) => !rollbackMessageIds.has(message.id),
              ),
            );
          } catch (rollbackError) {
            messageRollbackFailed = true;
            messageRollbackError = rollbackError;
          }
        }
        if (messageRollbackFailed) {
          const failure = new AggregateError(
            [err, messageRollbackError],
            "[CopilotKit] useInterrupt: resume failed and tool-result message rollback failed; retry is disabled.",
            { cause: err },
          );
          console.error(
            "[CopilotKit] useInterrupt: resume transaction failed closed because tool-result rollback failed.",
            failure,
          );
          throw failure;
        }
        console.error(
          "[CopilotKit] useInterrupt: resume transaction failed; rolled back for retry.",
          err,
        );
        if (pendingRef.current?.generation === current.generation) {
          responsesRef.current = previousResponses;
          resumeSubmittedRef.current = false;
        }
        throw err;
      }
    },
    [invalidatePending],
  );

  const resolveForGeneration = useCallback(
    async (
      generation: number,
      payload: TResult | undefined,
      interruptId?: string,
    ) => {
      const current = getPendingForGeneration(generation);
      if (current.kind === "legacy") {
        try {
          return await current.copilotkit.runAgent({
            agent: current.agent,
            forwardedProps: {
              command: { resume: payload, interruptEvent: current.event.value },
            },
          });
        } catch (err) {
          console.error(
            "[CopilotKit] useInterrupt resolve: runAgent rejected; clearing pending + rethrowing",
            err,
          );
          if (pendingRef.current?.generation === current.generation) {
            invalidatePending();
          }
          throw err;
        }
      }

      if (current.interrupts.length > 1 && interruptId === undefined) {
        throw new Error(
          `[CopilotKit] useInterrupt: interruptId is required while ${current.interrupts.length} interrupts are open.`,
        );
      }
      const id = interruptId ?? current.interrupts[0]?.id;
      if (!id || !current.interrupts.some((interrupt) => interrupt.id === id)) {
        throw new Error(
          `[CopilotKit] useInterrupt: unknown interrupt id "${String(id)}".`,
        );
      }
      if (Object.hasOwn(responsesRef.current, id)) {
        throw new Error(
          `[CopilotKit] useInterrupt: interrupt id "${id}" is already addressed.`,
        );
      }
      const previousResponses = cloneResponses(responsesRef.current);
      responsesRef.current[id] = { status: "resolved", payload };
      return submitStandardIfComplete(current, previousResponses);
    },
    [getPendingForGeneration, invalidatePending, submitStandardIfComplete],
  );

  const cancelForGeneration = useCallback(
    async (generation: number, interruptId?: string) => {
      const current = getPendingForGeneration(generation);
      if (current.kind === "legacy") {
        // Legacy interrupts have no cancel semantics; dismiss without resuming.
        console.warn(
          "[CopilotKit] useInterrupt: cancel() is not supported for legacy on_interrupt interrupts; dismissing.",
        );
        invalidatePending();
        return;
      }

      if (current.interrupts.length > 1 && interruptId === undefined) {
        throw new Error(
          `[CopilotKit] useInterrupt: interruptId is required while ${current.interrupts.length} interrupts are open.`,
        );
      }
      const id = interruptId ?? current.interrupts[0]?.id;
      if (!id || !current.interrupts.some((interrupt) => interrupt.id === id)) {
        throw new Error(
          `[CopilotKit] useInterrupt: unknown interrupt id "${String(id)}".`,
        );
      }
      if (Object.hasOwn(responsesRef.current, id)) {
        throw new Error(
          `[CopilotKit] useInterrupt: interrupt id "${id}" is already addressed.`,
        );
      }
      const previousResponses = cloneResponses(responsesRef.current);
      responsesRef.current[id] = { status: "cancelled" };
      return submitStandardIfComplete(current, previousResponses);
    },
    [getPendingForGeneration, invalidatePending, submitStandardIfComplete],
  );

  // The callbacks handed to user code are permanently bound to the pending
  // generation that created them. They cannot accidentally read a replacement
  // set from pendingRef later.
  const actions = useMemo(() => {
    if (!pending) return null;
    return {
      resolve: ((payload: TResult | undefined, interruptId?: string) =>
        resolveForGeneration(
          pending.generation,
          payload,
          interruptId,
        )) as InterruptResolveFn<TResult>,
      cancel: ((interruptId?: string) =>
        cancelForGeneration(
          pending.generation,
          interruptId,
        )) as InterruptCancelFn,
    };
  }, [pending, resolveForGeneration, cancelForGeneration]);

  // Stabilize consumer-supplied callbacks behind refs so inline lambdas do not
  // churn the element memo identity or the handler effect.
  const renderRef = useRef(config.render);
  renderRef.current = config.render;
  const enabledRef = useRef(config.enabled);
  enabledRef.current = config.enabled;
  const handlerRef = useRef(config.handler);
  handlerRef.current = config.handler;

  // Predicate evaluator: a throw is treated as "disabled" (false) and logged.
  const isEnabled = (event: InterruptEvent): boolean => {
    const predicate = enabledRef.current;
    if (!predicate) return true;
    try {
      return predicate(event);
    } catch (err) {
      console.error(
        "[CopilotKit] useInterrupt enabled predicate threw; treating interrupt as disabled:",
        err,
      );
      return false;
    }
  };

  useEffect(() => {
    if (!pending || !actions) {
      setHandlerResult(null);
      return;
    }
    const legacyEvent = toLegacyEvent(pending);
    if (!isEnabled(legacyEvent)) {
      setHandlerResult(null);
      return;
    }
    const handler = handlerRef.current;
    if (!handler) {
      setHandlerResult(null);
      return;
    }

    let cancelled = false;
    let maybePromise: ReturnType<typeof handler>;
    try {
      maybePromise = handler({
        event: legacyEvent,
        interrupt: pending.kind === "standard" ? pending.interrupts[0] : null,
        interrupts: pending.kind === "standard" ? pending.interrupts : [],
        resolve: actions.resolve,
        cancel: actions.cancel,
      });
    } catch (err) {
      console.error(
        "[CopilotKit] useInterrupt handler threw; result will be null:",
        err,
      );
      if (!cancelled) setHandlerResult(null);
      return () => {
        cancelled = true;
      };
    }

    if (isPromiseLike(maybePromise)) {
      Promise.resolve(maybePromise)
        .then((resolved) => {
          if (!cancelled) setHandlerResult(resolved);
        })
        .catch((err) => {
          console.error(
            "[CopilotKit] useInterrupt handler rejected; result will be null:",
            err,
          );
          if (!cancelled) setHandlerResult(null);
        });
    } else {
      setHandlerResult(maybePromise);
    }

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, actions]);

  const element = useMemo(() => {
    if (!pending || !actions) return null;
    const legacyEvent = toLegacyEvent(pending);
    if (!isEnabled(legacyEvent)) return null;

    return renderRef.current({
      event: legacyEvent,
      interrupt: pending.kind === "standard" ? pending.interrupts[0] : null,
      interrupts: pending.kind === "standard" ? pending.interrupts : [],
      result: handlerResult,
      resolve: actions.resolve,
      cancel: actions.cancel,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, handlerResult, actions]);

  // Publish to core for in-chat rendering. Publish-only.
  useEffect(() => {
    if (config.renderInChat === false) return;
    copilotkit.setInterruptElement(element);
  }, [element, config.renderInChat, copilotkit]);

  // Nullify on true unmount only.
  useEffect(() => {
    if (config.renderInChat === false) return;
    return () => {
      copilotkit.setInterruptElement(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (config.renderInChat === false) {
    return element as UseInterruptReturn<TRenderInChat>;
  }

  return undefined as UseInterruptReturn<TRenderInChat>;
}
