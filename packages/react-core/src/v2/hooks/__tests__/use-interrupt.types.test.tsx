import { describe, expect, expectTypeOf, it } from "vitest";
import { useInterrupt } from "../use-interrupt";
import type { InterruptResolveFn } from "../../types/interrupt";

type ApprovalDecision = Readonly<{ approved: boolean }>;
type UnionDecision =
  | Readonly<{ kind: "approve"; approved: boolean }>
  | Readonly<{ kind: "reject"; reason: string }>;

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
      const validDecision: ApprovalDecision = { approved: true };
      void resolve(validDecision);

      // @ts-expect-error typed interrupt results are required
      void resolve();
      // @ts-expect-error the approved field is required
      void resolve({});
      // @ts-expect-error approved must be boolean
      void resolve({ approved: "yes" });
      // @ts-expect-error excess object-literal fields are rejected
      void resolve({ approved: true, reason: "extra" });

      const decisionVariable = { approved: true, reason: "extra" };
      // @ts-expect-error inferred variables cannot carry undeclared fields
      void resolve(decisionVariable);

      const spreadDecision = {
        ...validDecision,
        reason: "extra",
      };
      // @ts-expect-error spreads cannot carry undeclared fields
      void resolve(spreadDecision);

      type ApprovalDecisionAlias = ApprovalDecision & {
        reason: string;
      };
      const aliasedDecision: ApprovalDecisionAlias = {
        approved: true,
        reason: "extra",
      };
      // @ts-expect-error structurally assignable aliases remain exact
      void resolve(aliasedDecision);

      return <></>;
    },
  });

  return null;
}

function DiscriminatedUnionInterruptFixture() {
  useInterrupt<UnionDecision>({
    render: ({ resolve }) => {
      void resolve({ kind: "approve", approved: true });
      void resolve({ kind: "reject", reason: "not allowed" });

      const validApprove: Extract<UnionDecision, { kind: "approve" }> = {
        kind: "approve",
        approved: false,
      };
      const validReject: Extract<UnionDecision, { kind: "reject" }> = {
        kind: "reject",
        reason: "policy",
      };
      void resolve(validApprove);
      void resolve(validReject);

      const approveWithExtra = {
        kind: "approve" as const,
        approved: true,
        reason: "undeclared for approve",
      };
      // @ts-expect-error each discriminated branch remains exact for variables
      void resolve(approveWithExtra);

      const rejectWithExtra = {
        kind: "reject" as const,
        reason: "not allowed",
        approved: false,
      };
      // @ts-expect-error fields from another branch cannot leak into this branch
      void resolve(rejectWithExtra);

      return <></>;
    },
  });

  return null;
}

void UntypedInterruptFixture;
void TypedInterruptFixture;
void DiscriminatedUnionInterruptFixture;

describe("useInterrupt type contract", () => {
  it("is enforced by the package typecheck", () => {
    expect(true).toBe(true);
  });
});
