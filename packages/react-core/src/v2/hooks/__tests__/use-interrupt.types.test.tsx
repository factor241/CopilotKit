import { describe, expect, expectTypeOf, it } from "vitest";
import { useInterrupt } from "../use-interrupt";
import type { InterruptResolveFn } from "../../types/interrupt";

type ApprovalDecision = Readonly<{ approved: boolean }>;

// These components are compile-time fixtures. They are intentionally never
// rendered: the package `check-types` target validates the resolve contracts.
function UntypedInterruptFixture() {
  useInterrupt({
    render: ({ resolve }) => {
      expectTypeOf(resolve).toEqualTypeOf<InterruptResolveFn>();

      void resolve();
      void resolve(undefined);
      void resolve({ anyShapeRemainsAllowed: true });

      return <></>;
    },
  });

  return null;
}

function TypedInterruptFixture() {
  useInterrupt<ApprovalDecision>({
    render: ({ resolve }) => {
      expectTypeOf(resolve).toEqualTypeOf<
        InterruptResolveFn<ApprovalDecision>
      >();

      void resolve({ approved: true });
      void resolve({ approved: false }, "approval-1");

      // @ts-expect-error typed interrupt results are required
      void resolve();
      // @ts-expect-error the approved field is required
      void resolve({});
      // @ts-expect-error approved must be boolean
      void resolve({ approved: "yes" });
      // @ts-expect-error excess object-literal fields are rejected
      void resolve({ approved: true, reason: "extra" });

      return <></>;
    },
  });

  return null;
}

void UntypedInterruptFixture;
void TypedInterruptFixture;

describe("useInterrupt type contract", () => {
  it("is enforced by the package typecheck", () => {
    expect(true).toBe(true);
  });
});
