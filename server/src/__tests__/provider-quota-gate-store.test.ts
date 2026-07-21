import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { decideProviderQuotaDispatch } from "../services/provider-quota-gate.ts";
import {
  PROVIDER_QUOTA_GATE_ENTITY_TYPE,
  loadProviderQuotaGateState,
  recordProviderQuotaSignal_persisted,
  recordProviderQuotaProbe_persisted,
  recordProviderQuotaHold_persisted,
  resolveProviderQuotaGate_persisted,
} from "../services/provider-quota-gate-store.ts";
import { activityLog } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres provider-quota-gate-store tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("provider quota gate store", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  let companyId = "";
  let agentId = "";
  let siblingAgentId = "";
  const adapterType = "claude_local";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-provider-quota-gate-store-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    companyId = randomUUID();
    agentId = randomUUID();
    siblingAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values(
      [agentId, siblingAgentId].map((id, index) => ({
        id,
        companyId,
        name: `agent-${index}`,
        role: "engineer",
        status: "running",
        adapterType,
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })),
    );
  }

  async function gateActivityActions(scopeAgentId: string) {
    const rows = await db
      .select({ action: activityLog.action })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.entityType, PROVIDER_QUOTA_GATE_ENTITY_TYPE),
          eq(activityLog.agentId, scopeAgentId),
        ),
      );
    return rows.map((r) => r.action);
  }

  it("opens once, allows exactly two probes, then holds — resolve reopens dispatch", async () => {
    await seed();
    const scope = { adapterType, agentId };
    const t0 = new Date("2026-07-19T00:00:00.000Z");

    // Closed gate → dispatch normally.
    expect(await loadProviderQuotaGateState(db, scope)).toBeNull();
    expect(decideProviderQuotaDispatch(null, t0).action).toBe("dispatch");

    // First quota signal opens the gate (no probe consumed).
    await recordProviderQuotaSignal_persisted(db, {
      scope,
      companyId,
      observedAt: t0,
      runId: randomUUID(),
    });
    let state = await loadProviderQuotaGateState(db, scope);
    expect(state).not.toBeNull();
    expect(state!.probesUsed).toBe(0);

    // Probe 1 and probe 2 are allowed; each is recorded.
    for (let n = 1; n <= 2; n += 1) {
      state = await loadProviderQuotaGateState(db, scope);
      const decision = decideProviderQuotaDispatch(state, new Date("2026-07-19T00:05:00.000Z"));
      expect(decision).toMatchObject({ action: "probe", probeNumber: n });
      await recordProviderQuotaProbe_persisted(db, {
        scope,
        companyId,
        probeNumber: n,
        now: new Date("2026-07-19T00:05:00.000Z"),
      });
    }

    // Probe budget spent → hold, no more provider calls.
    state = await loadProviderQuotaGateState(db, scope);
    expect(state!.probesUsed).toBe(2);
    const held = decideProviderQuotaDispatch(state, new Date("2026-07-19T00:06:00.000Z"));
    expect(held).toMatchObject({ action: "hold", reason: "probe_budget_exhausted" });
    await recordProviderQuotaHold_persisted(db, {
      scope,
      companyId,
      reason: "probe_budget_exhausted",
      retryNotBefore: null,
    });

    // A sibling agent (different credential) is never blocked by this scope.
    expect(await loadProviderQuotaGateState(db, { adapterType, agentId: siblingAgentId })).toBeNull();

    // Resolve closes the gate; held runs dispatch on next wake.
    await resolveProviderQuotaGate_persisted(db, {
      scope,
      companyId,
      reason: "probe_succeeded",
    });
    expect(await loadProviderQuotaGateState(db, scope)).toBeNull();
    expect(decideProviderQuotaDispatch(null, new Date("2026-07-19T00:07:00.000Z")).action).toBe(
      "dispatch",
    );

    // Resolving an already-closed gate is a no-op (idempotent).
    await resolveProviderQuotaGate_persisted(db, {
      scope,
      companyId,
      reason: "normalized",
    });

    // Operator visibility: one open, two probes, one hold, one resolve.
    expect(await gateActivityActions(agentId)).toEqual([
      "provider_quota_gate.opened",
      "provider_quota_gate.probe_allowed",
      "provider_quota_gate.probe_allowed",
      "provider_quota_gate.held",
      "provider_quota_gate.resolved",
    ]);
  });

  it("holds without spending a probe while a parsed reset time is in the future", async () => {
    await seed();
    const scope = { adapterType, agentId };
    const observedAt = new Date("2026-07-19T00:00:00.000Z");
    const retryNotBefore = new Date("2026-07-19T01:00:00.000Z");

    await recordProviderQuotaSignal_persisted(db, {
      scope,
      companyId,
      observedAt,
      retryNotBefore,
      runId: randomUUID(),
    });

    const state = await loadProviderQuotaGateState(db, scope);
    // Before reset: hold, do not consume the probe budget.
    const before = decideProviderQuotaDispatch(state, new Date("2026-07-19T00:30:00.000Z"));
    expect(before).toMatchObject({ action: "hold", reason: "waiting_for_reset" });
    expect(state!.probesUsed).toBe(0);

    // After reset: a probe becomes allowed.
    const after = decideProviderQuotaDispatch(state, new Date("2026-07-19T01:30:00.000Z"));
    expect(after).toMatchObject({ action: "probe", probeNumber: 1 });
  });

  it("keeps the gate open idempotently across repeated signals from the same window", async () => {
    await seed();
    const scope = { adapterType, agentId };
    const openedAt = new Date("2026-07-19T00:00:00.000Z");

    await recordProviderQuotaSignal_persisted(db, {
      scope,
      companyId,
      observedAt: openedAt,
      runId: randomUUID(),
    });
    // A later signal (e.g. a probe that itself hit quota) does not reset probes
    // or reopen; it only adopts a newly parsed reset time.
    const laterReset = new Date("2026-07-19T02:00:00.000Z");
    await recordProviderQuotaSignal_persisted(db, {
      scope,
      companyId,
      observedAt: new Date("2026-07-19T00:10:00.000Z"),
      retryNotBefore: laterReset,
      runId: randomUUID(),
    });

    const state = await loadProviderQuotaGateState(db, scope);
    expect(state!.openedAt.toISOString()).toBe(openedAt.toISOString());
    expect(state!.probesUsed).toBe(0);
    expect(state!.retryNotBefore?.toISOString()).toBe(laterReset.toISOString());

    // Only one "opened" activity row despite two signals.
    const opens = (await gateActivityActions(agentId)).filter(
      (a) => a === "provider_quota_gate.opened",
    );
    expect(opens).toHaveLength(1);
  });
});
