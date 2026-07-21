CREATE TABLE IF NOT EXISTS "provider_quota_gates" (
  "adapter_type" text NOT NULL,
  "agent_id" uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  "company_id" uuid NOT NULL REFERENCES companies(id),
  "opened_at" timestamptz NOT NULL,
  "probes_used" integer NOT NULL DEFAULT 0,
  "retry_not_before" timestamptz,
  "last_signal_run_id" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "provider_quota_gates_pk" PRIMARY KEY ("adapter_type", "agent_id")
);

CREATE INDEX IF NOT EXISTS provider_quota_gates_company_idx
  ON provider_quota_gates (company_id);
