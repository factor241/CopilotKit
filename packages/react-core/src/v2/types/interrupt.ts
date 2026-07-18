import type { Interrupt, ResumeEntry, RunAgentResult } from "@ag-ui/client";

export type { Interrupt, ResumeEntry };

/** Legacy custom-event interrupt payload (agent emits a custom `on_interrupt` event). */
export interface InterruptEvent<TValue = unknown> {
  name: string;
  value: TValue;
}

/**
 * Resolve the agent with user input for an interrupt.
 *
 * - Standard interrupts: records `{ status: "resolved", payload }` for the target
 *   interrupt. When multiple interrupts are open, `interruptId` is required.
 *   Resumes once every open interrupt is addressed exactly once; returns the
 *   resume run result, or `void` while still awaiting others.
 * - Legacy interrupts: resumes immediately via `command.resume = payload`.
 * - Supplying `TResult` makes `payload` required and type-checked. The default
 *   remains an optional `unknown` payload for backward compatibility.
 */
type ExactInterruptPayload<
  TResult,
  TPayload extends TResult,
> = TResult extends unknown
  ? TPayload extends TResult
    ? TPayload & Record<Exclude<keyof TPayload, keyof TResult>, never>
    : never
  : never;

type TypedInterruptResolveFn<TResult> = <TPayload extends TResult>(
  payload: ExactInterruptPayload<TResult, TPayload>,
  interruptId?: string,
) => Promise<RunAgentResult | void>;

export type InterruptResolveFn<TResult = unknown> = unknown extends TResult
  ? (payload?: TResult, interruptId?: string) => Promise<RunAgentResult | void>
  : TypedInterruptResolveFn<TResult>;

/**
 * Cancel an interrupt.
 *
 * - Standard interrupts: records `{ status: "cancelled" }` for the target interrupt
 *   (defaults to the primary one when only one is open), then resumes once all
 *   are addressed. When multiple interrupts are open, `interruptId` is required.
 * - Legacy interrupts: dismisses the pending interrupt without resuming.
 */
export type InterruptCancelFn = (
  interruptId?: string,
) => Promise<RunAgentResult | void>;

export interface InterruptHandlerProps<TValue = unknown, TResult = unknown> {
  /**
   * Legacy event shape (`{ name, value }`). Always present for back-compat: for
   * standard interrupts, `value` is the primary `Interrupt` and `name` is `"on_interrupt"`.
   * Prefer `interrupt` / `interrupts` for standard interrupts.
   */
  event: InterruptEvent<TValue>;
  /** Primary standard interrupt (`interrupts[0]`), or `null` for legacy interrupts. */
  interrupt: Interrupt | null;
  /** All open standard interrupts (empty array for legacy interrupts). */
  interrupts: Interrupt[];
  resolve: InterruptResolveFn<TResult>;
  cancel: InterruptCancelFn;
}

export interface InterruptRenderProps<
  TValue = unknown,
  THandlerResult = unknown,
  TResult = unknown,
> {
  event: InterruptEvent<TValue>;
  interrupt: Interrupt | null;
  interrupts: Interrupt[];
  result: THandlerResult;
  resolve: InterruptResolveFn<TResult>;
  cancel: InterruptCancelFn;
}
