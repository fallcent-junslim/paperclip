import { describe, expect, it } from "vitest";

import {
  DEFAULT_PROVIDER_QUOTA_PROBE_LIMIT,
  decideProviderQuotaDispatch,
  providerQuotaScopeKey,
  recordProviderQuotaProbe,
  recordProviderQuotaSignal,
  resolveProviderQuotaGate,
  type ProviderQuotaGateState,
} from "./provider-quota-gate.ts";

/**
 * One dispatch attempt from the de-identified incident ledger: which agent
 * (credential) and provider tried to run, and whether that attempt actually
 * reached the provider.
 */
type LedgerRun = {
  adapterType: string;
  agentId: string;
  issueId: string;
  errorFamily: "provider_quota" | "claude_auth_required" | null;
};

/**
 * Replay the ledger through a gate whose scope key is chosen by `scopeKeyOf`.
 * Returns how many runs actually called the provider. A run calls the provider
 * when the gate says `dispatch`, `open`, or `probe`; a `hold` means the run was
 * parked without touching the provider. This is the reducer the completion
 * criteria are measured against.
 */
function providerCallsUnderGate(
  ledger: LedgerRun[],
  scopeKeyOf: (run: LedgerRun) => string,
  now: Date,
  probeLimit = DEFAULT_PROVIDER_QUOTA_PROBE_LIMIT,
): number {
  const states = new Map<string, ProviderQuotaGateState | null>();
  let providerCalls = 0;

  for (const run of ledger) {
    // Only provider_quota participates in the gate; other families are untouched.
    if (run.errorFamily !== "provider_quota") {
      providerCalls += 1; // dispatched normally, provider was called
      continue;
    }

    const key = scopeKeyOf(run);
    const state = states.get(key) ?? null;
    const decision = decideProviderQuotaDispatch(state, now, probeLimit);

    if (decision.action === "hold") {
      continue; // parked, no provider call
    }

    providerCalls += 1; // dispatch | probe both reach the provider
    if (decision.action === "dispatch") {
      // First call in scope; in this ledger it hit quota, opening the gate.
      // Opening does NOT consume a probe slot -- it IS the first signal.
      states.set(key, recordProviderQuotaSignal(state, now));
    } else {
      // A probe that itself hit quota: consume a probe slot, gate stays open.
      states.set(key, recordProviderQuotaProbe(recordProviderQuotaSignal(state, now)));
    }
  }

  return providerCalls;
}

/**
 * Build the de-identified incident shape: a single (provider + agent) that hit
 * `provider_quota` across many issues, at most a few attempts per issue.
 * 13 issues with 1-3 attempts + 1 issue-less run = 24 attempts total, matching
 * the ledger baseline.
 */
function buildSingleScopeQuotaLedger(): LedgerRun[] {
  const runs: LedgerRun[] = [];
  const attemptsPerIssue = [3, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1]; // 13 issues => 23
  attemptsPerIssue.forEach((attempts, i) => {
    for (let a = 0; a < attempts; a += 1) {
      runs.push({
        adapterType: "claude_local",
        agentId: "agent-alpha",
        issueId: `issue-${i}`,
        errorFamily: "provider_quota",
      });
    }
  });
  // One issue-less run (e.g. a system/continuation wake) for the same credential.
  runs.push({ adapterType: "claude_local", agentId: "agent-alpha", issueId: "", errorFamily: "provider_quota" });
  return runs;
}

const NOW = new Date("2026-07-19T12:00:00Z");

describe("provider-quota-gate scope key", () => {
  it("keys on provider (adapter type) + agent, not host/company", () => {
    expect(providerQuotaScopeKey({ adapterType: "claude_local", agentId: "a1" })).toBe("claude_local:a1");
    // Different agent on the same provider is a different scope.
    expect(providerQuotaScopeKey({ adapterType: "claude_local", agentId: "a2" }))
      .not.toBe(providerQuotaScopeKey({ adapterType: "claude_local", agentId: "a1" }));
    // Same agent identity string on a different provider is a different scope.
    expect(providerQuotaScopeKey({ adapterType: "codex_local", agentId: "a1" }))
      .not.toBe(providerQuotaScopeKey({ adapterType: "claude_local", agentId: "a1" }));
  });
});

describe("provider-quota-gate ledger reduction (completion criteria)", () => {
  it("provider+agent gate reduces 24 quota runs to 3 (first signal + 2 probes) => -21", () => {
    const ledger = buildSingleScopeQuotaLedger();
    expect(ledger).toHaveLength(24);

    const calls = providerCallsUnderGate(
      ledger,
      (r) => providerQuotaScopeKey(r),
      NOW,
    );

    expect(calls).toBe(3); // 1 opening signal + 2 health probes
    expect(calls - ledger.length).toBe(-21);
  });

  it("per-ISSUE gate replays the same ledger with reduction 0 (control)", () => {
    const ledger = buildSingleScopeQuotaLedger();

    // Per-issue gate: scope includes issueId, so no cross-issue sharing.
    const calls = providerCallsUnderGate(
      ledger,
      (r) => `${r.adapterType}:${r.agentId}:${r.issueId}`,
      NOW,
    );

    // Every issue has <= probeLimit + 1 attempts (first signal + 2 probes),
    // so a per-issue gate never holds anything: no cross-issue sharing => 0.
    expect(calls).toBe(ledger.length);
    expect(calls - ledger.length).toBe(0);
  });

  it("claude_auth_required runs are unchanged by the gate", () => {
    const authRuns: LedgerRun[] = Array.from({ length: 29 }, (_, i) => ({
      adapterType: "claude_local",
      agentId: "agent-alpha",
      issueId: `auth-${i}`,
      errorFamily: "claude_auth_required",
    }));

    const calls = providerCallsUnderGate(authRuns, (r) => providerQuotaScopeKey(r), NOW);
    expect(calls).toBe(29); // none held, classification/execution unchanged
  });

  it("is provider-generic: codex_local quota is gated independently of claude_local", () => {
    const ledger: LedgerRun[] = [
      ...Array.from({ length: 6 }, (_, i) => ({
        adapterType: "claude_local", agentId: "agent-alpha", issueId: `c-${i}`, errorFamily: "provider_quota" as const,
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        adapterType: "codex_local", agentId: "agent-beta", issueId: `x-${i}`, errorFamily: "provider_quota" as const,
      })),
    ];

    const calls = providerCallsUnderGate(ledger, (r) => providerQuotaScopeKey(r), NOW);
    // Each of the two independent credentials gets its own 1 + 2 budget => 6.
    expect(calls).toBe(6);
  });

  it("a sibling agent on the same provider is NOT blocked by another agent's quota", () => {
    const ledger: LedgerRun[] = [
      ...Array.from({ length: 5 }, (_, i) => ({
        adapterType: "claude_local", agentId: "agent-alpha", issueId: `a-${i}`, errorFamily: "provider_quota" as const,
      })),
      // Sibling on the same provider, different credential: must still probe.
      { adapterType: "claude_local", agentId: "agent-beta", issueId: "b-0", errorFamily: "provider_quota" },
    ];

    const calls = providerCallsUnderGate(ledger, (r) => providerQuotaScopeKey(r), NOW);
    // alpha: 3 (1+2), beta: 1 => 4. A host-global gate would wrongly hold beta.
    expect(calls).toBe(4);
  });
});

describe("provider-quota-gate probe budget and resume", () => {
  it("holds without a provider call once the probe budget is spent", () => {
    let state = recordProviderQuotaSignal(null, NOW); // gate opens

    // Consume the two probe slots.
    for (let i = 0; i < DEFAULT_PROVIDER_QUOTA_PROBE_LIMIT; i += 1) {
      const decision = decideProviderQuotaDispatch(state, NOW);
      expect(decision.action).toBe("probe");
      state = recordProviderQuotaProbe(state);
    }

    // Third attempt and beyond: held, no provider call.
    expect(decideProviderQuotaDispatch(state, NOW)).toMatchObject({
      action: "hold",
      reason: "probe_budget_exhausted",
    });
  });

  it("holds until a parsed reset time, then allows a probe", () => {
    const reset = new Date(NOW.getTime() + 60_000);
    const state = recordProviderQuotaSignal(null, NOW, reset);

    expect(decideProviderQuotaDispatch(state, NOW)).toMatchObject({ action: "hold", reason: "waiting_for_reset" });
    // After reset, a probe slot is offered.
    expect(decideProviderQuotaDispatch(state, new Date(reset.getTime() + 1))).toMatchObject({ action: "probe" });
  });

  it("resolve closes the gate so held runs dispatch again (idempotent)", () => {
    expect(resolveProviderQuotaGate()).toBeNull();
    expect(decideProviderQuotaDispatch(resolveProviderQuotaGate(), NOW)).toMatchObject({
      action: "dispatch",
      reason: "ready",
    });
  });
});
