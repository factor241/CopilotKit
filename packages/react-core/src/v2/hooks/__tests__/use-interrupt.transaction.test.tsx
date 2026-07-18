import React from "react";
import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as AgUiClient from "@ag-ui/client";

const buildResumeState = vi.hoisted(() => ({
  actual: undefined as typeof AgUiClient.buildResumeArray | undefined,
  mock: vi.fn(),
}));

vi.mock("@ag-ui/client", async (importOriginal) => {
  const actual = await importOriginal<typeof AgUiClient>();
  buildResumeState.actual = actual.buildResumeArray;
  return {
    ...actual,
    buildResumeArray: buildResumeState.mock,
  };
});

vi.mock("../../context", () => ({
  useCopilotKit: vi.fn(),
}));

vi.mock("../use-agent", () => ({
  useAgent: vi.fn(),
}));

import { useInterrupt } from "../use-interrupt";
import { useCopilotKit } from "../../context";
import { useAgent } from "../use-agent";

type SubscriptionHandlers = {
  onRunStartedEvent?: () => void;
  onRunFinishedEvent?: (params: {
    outcome: "interrupt";
    interrupts: AgUiClient.Interrupt[];
  }) => void;
  onRunFinalized?: () => void;
};

describe("useInterrupt resume transaction", () => {
  let handlers: SubscriptionHandlers;
  let runAgent: ReturnType<typeof vi.fn>;
  let resolve: (...args: any[]) => Promise<unknown>;

  beforeEach(() => {
    handlers = {};
    runAgent = vi
      .fn()
      .mockResolvedValue({ result: undefined, newMessages: [] });
    buildResumeState.mock.mockReset();
    buildResumeState.mock.mockImplementation((interrupts, responses) =>
      buildResumeState.actual!(interrupts, responses),
    );
    vi.mocked(useCopilotKit).mockReturnValue({
      copilotkit: {
        runAgent,
        setInterruptElement: vi.fn(),
      },
    } as never);
    vi.mocked(useAgent).mockReturnValue({
      agent: {
        subscribe: (next: SubscriptionHandlers) => {
          handlers = next;
          return { unsubscribe: vi.fn() };
        },
        addMessage: vi.fn(),
      },
    } as never);
  });

  function Harness() {
    useInterrupt({
      render: (props) => {
        resolve = props.resolve;
        return <></>;
      },
    });
    return null;
  }

  function fire(interrupts: AgUiClient.Interrupt[]) {
    act(() => handlers.onRunStartedEvent?.());
    act(() =>
      handlers.onRunFinishedEvent?.({ outcome: "interrupt", interrupts }),
    );
    act(() => handlers.onRunFinalized?.());
  }

  it("rolls back a buildResumeArray failure so the same control can retry", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const buildError = new Error("build resume failed");
    buildResumeState.mock.mockImplementationOnce(() => {
      throw buildError;
    });
    render(<Harness />);
    fire([{ id: "approval", reason: "confirmation" }]);

    await act(async () => {
      await expect(resolve({ approved: true })).rejects.toBe(buildError);
    });
    expect(runAgent).not.toHaveBeenCalled();

    await act(async () => {
      await resolve({ approved: false });
    });
    expect(runAgent).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });
});
