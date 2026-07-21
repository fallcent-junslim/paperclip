import { pgTable, uuid, text, integer, timestamp, primaryKey, index } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";

/**
 * Cross-issue provider-quota dispatch gate state, one row per open gate.
 *
 * A gate scope is one credential: a provider (`adapterType`) plus the agent
 * that owns it. When an adapter emits a `provider_quota` signal the recovery
 * path opens a gate for that scope; after the first signal only a small, fixed
 * number of health probes are allowed and every other run in the same scope is
 * held instead of re-calling the exhausted provider. A probe success or an
 * explicit normalization signal resolves (deletes) the row, and held runs
 * resume idempotently on their next wake. Absence of a row means the gate is
 * closed (ready). The decision logic lives in
 * `server/src/services/provider-quota-gate.ts`; this table is its persistence.
 */
export const providerQuotaGates = pgTable(
  "provider_quota_gates",
  {
    adapterType: text("adapter_type").notNull(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id),
    /** When the gate first opened for this scope. */
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
    /** Health probes already dispatched since `openedAt`. */
    probesUsed: integer("probes_used").notNull().default(0),
    /** Provider-reported reset time, if parsed. null => resume needs a probe/operator. */
    retryNotBefore: timestamp("retry_not_before", { withTimezone: true }),
    /** The run whose failure last recorded a quota signal into this scope. */
    lastSignalRunId: uuid("last_signal_run_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.adapterType, table.agentId] }),
    companyIdx: index("provider_quota_gates_company_idx").on(table.companyId),
  }),
);
