/**
 * Persistence + operator visibility for the provider-quota dispatch gate.
 *
 * The decision logic is the pure core in `provider-quota-gate.ts`. This module
 * is the thin persistence wrapper the real dispatch boundaries call: it loads a
 * scope's gate state from `provider_quota_gates`, folds quota signals in,
 * records probes, resolves (closes) the gate, and emits operator-visible
 * activity-log entries for each transition. It deliberately holds no decision
 * logic of its own so the two concerns stay independently testable.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { providerQuotaGates } from "@paperclipai/db";
import { logActivity } from "./activity-log.js";
import {
  type ProviderQuotaScope,
  type ProviderQuotaGateState,
  providerQuotaScopeKey,
  recordProviderQuotaSignal,
} from "./provider-quota-gate.js";

/** entityType used for gate activity-log rows. */
export const PROVIDER_QUOTA_GATE_ENTITY_TYPE = "provider_quota_gate";

/** A DB handle or an open transaction; both satisfy the drizzle query surface. */
type DbOrTx = Db;

/** Row shape persisted for one open gate. */
type ProviderQuotaGateRow = typeof providerQuotaGates.$inferSelect;

function rowToState(row: ProviderQuotaGateRow): ProviderQuotaGateState {
  return {
    openedAt: row.openedAt,
    probesUsed: row.probesUsed,
    retryNotBefore: row.retryNotBefore ?? null,
  };
}

/**
 * Load the persisted gate state for a scope, or `null` if the gate is closed
 * (no row). `null` means the decision core will `dispatch` normally.
 */
export async function loadProviderQuotaGateState(
  db: DbOrTx,
  scope: ProviderQuotaScope,
): Promise<ProviderQuotaGateState | null> {
  const row = await db
    .select()
    .from(providerQuotaGates)
    .where(
      and(
        eq(providerQuotaGates.adapterType, scope.adapterType),
        eq(providerQuotaGates.agentId, scope.agentId),
      ),
    )
    .then((rows) => rows[0] ?? null);
  return row ? rowToState(row) : null;
}

/**
 * Fold a quota failure signal into the scope's persisted state. First signal
 * opens the gate; a later signal that carries a parsed reset time adopts it.
 * Recording a signal never consumes a probe slot. Idempotent per (scope, run):
 * re-recording the same run's signal only refreshes `retryNotBefore`.
 * Returns the state after folding.
 */
export async function recordProviderQuotaSignal_persisted(
  db: DbOrTx,
  input: {
    scope: ProviderQuotaScope;
    companyId: string;
    observedAt: Date;
    retryNotBefore?: Date | null;
    runId?: string | null;
  },
): Promise<ProviderQuotaGateState> {
  const previous = await loadProviderQuotaGateState(db, input.scope);
  const next = recordProviderQuotaSignal(
    previous,
    input.observedAt,
    input.retryNotBefore ?? null,
  );

  await db
    .insert(providerQuotaGates)
    .values({
      adapterType: input.scope.adapterType,
      agentId: input.scope.agentId,
      companyId: input.companyId,
      openedAt: next.openedAt,
      probesUsed: next.probesUsed,
      retryNotBefore: next.retryNotBefore,
      lastSignalRunId: input.runId ?? null,
      updatedAt: input.observedAt,
    })
    .onConflictDoUpdate({
      target: [providerQuotaGates.adapterType, providerQuotaGates.agentId],
      set: {
        // openedAt/probesUsed are preserved by the pure fold (`next`).
        retryNotBefore: next.retryNotBefore,
        lastSignalRunId: input.runId ?? null,
        updatedAt: input.observedAt,
      },
    });

  if (!previous) {
    await logGateActivity(db, {
      companyId: input.companyId,
      scope: input.scope,
      runId: input.runId ?? null,
      action: "provider_quota_gate.opened",
      details: {
        reason: "first_quota_signal",
        retryNotBefore: next.retryNotBefore?.toISOString() ?? null,
      },
    });
  }

  return next;
}

/**
 * Mark that a probe was dispatched for this scope (call after a `probe`/`open`
 * dispatch decision actually promotes a run). Increments `probesUsed`.
 */
export async function recordProviderQuotaProbe_persisted(
  db: DbOrTx,
  input: {
    scope: ProviderQuotaScope;
    companyId: string;
    probeNumber: number;
    runId?: string | null;
    now: Date;
  },
): Promise<void> {
  await db
    .update(providerQuotaGates)
    .set({ probesUsed: input.probeNumber, updatedAt: input.now })
    .where(
      and(
        eq(providerQuotaGates.adapterType, input.scope.adapterType),
        eq(providerQuotaGates.agentId, input.scope.agentId),
      ),
    );

  await logGateActivity(db, {
    companyId: input.companyId,
    scope: input.scope,
    runId: input.runId ?? null,
    action: "provider_quota_gate.probe_allowed",
    details: { probeNumber: input.probeNumber },
  });
}

/**
 * Record that a run was held (no provider call) because the probe budget is
 * spent or a reset time is pending. Visibility only — no state change.
 */
export async function recordProviderQuotaHold_persisted(
  db: DbOrTx,
  input: {
    scope: ProviderQuotaScope;
    companyId: string;
    reason: "probe_budget_exhausted" | "waiting_for_reset";
    retryNotBefore: Date | null;
    runId?: string | null;
  },
): Promise<void> {
  await logGateActivity(db, {
    companyId: input.companyId,
    scope: input.scope,
    runId: input.runId ?? null,
    action: "provider_quota_gate.held",
    details: {
      reason: input.reason,
      retryNotBefore: input.retryNotBefore?.toISOString() ?? null,
    },
  });
}

/**
 * Resolve (close) the gate for a scope: probe success or explicit
 * normalization. Deletes the row so held runs dispatch normally on their next
 * wake. Idempotent: resolving an already-closed scope is a no-op.
 */
export async function resolveProviderQuotaGate_persisted(
  db: DbOrTx,
  input: {
    scope: ProviderQuotaScope;
    companyId: string;
    reason: "probe_succeeded" | "normalized";
    runId?: string | null;
  },
): Promise<void> {
  const deleted = await db
    .delete(providerQuotaGates)
    .where(
      and(
        eq(providerQuotaGates.adapterType, input.scope.adapterType),
        eq(providerQuotaGates.agentId, input.scope.agentId),
      ),
    )
    .returning({ agentId: providerQuotaGates.agentId })
    .then((rows) => rows[0] ?? null);

  if (deleted) {
    await logGateActivity(db, {
      companyId: input.companyId,
      scope: input.scope,
      runId: input.runId ?? null,
      action: "provider_quota_gate.resolved",
      details: { reason: input.reason },
    });
  }
}

async function logGateActivity(
  db: DbOrTx,
  input: {
    companyId: string;
    scope: ProviderQuotaScope;
    runId: string | null;
    action: string;
    details: Record<string, unknown>;
  },
): Promise<void> {
  await logActivity(db, {
    companyId: input.companyId,
    actorType: "system",
    actorId: "recovery",
    agentId: input.scope.agentId,
    runId: input.runId,
    action: input.action,
    entityType: PROVIDER_QUOTA_GATE_ENTITY_TYPE,
    entityId: providerQuotaScopeKey(input.scope),
    details: {
      adapterType: input.scope.adapterType,
      agentId: input.scope.agentId,
      ...input.details,
    },
  });
}
