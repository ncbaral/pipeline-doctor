CREATE TABLE investigations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repo           text NOT NULL,
  run_id         bigint NOT NULL,
  run_attempt    int NOT NULL CHECK (run_attempt >= 1),
  head_sha       text NOT NULL,
  source         text NOT NULL CHECK (source IN ('webhook', 'reconcile', 'manual', 'eval')),
  status         text NOT NULL DEFAULT 'queued' CHECK (status IN (
                   'queued', 'running', 'dont_fix', 'diagnosed', 'awaiting_ci', 'pr_opened',
                   'fix_not_validated', 'failed', 'cost_capped')),
  classification text,
  decision       text,
  confidence     text,
  repair_branch  text,
  pr_url         text,
  fix_attempts   int NOT NULL DEFAULT 0 CHECK (fix_attempts BETWEEN 0 AND 2),
  cost_usd       numeric(10,4) NOT NULL DEFAULT 0,
  model          text,
  prompt_version text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repo, run_id, run_attempt)
);

CREATE TABLE attempts (
  investigation_id      uuid NOT NULL REFERENCES investigations(id),
  n                     int NOT NULL CHECK (n IN (1, 2)),
  contract              jsonb,
  error                 text,
  patch_rejected_reason text,
  repair_sha            text,
  ci_conclusion         text,
  ci_run_id             bigint,
  cost_usd              numeric(10,4),
  input_tokens          int,
  output_tokens         int,
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (investigation_id, n)
);

CREATE TABLE webhook_deliveries (
  delivery_id text PRIMARY KEY,
  event       text,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE eval_runs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  model          text,
  prompt_version text,
  git_sha        text,
  scores         jsonb,
  acceptance     jsonb,
  created_at     timestamptz NOT NULL DEFAULT now()
);
