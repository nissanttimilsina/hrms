-- GitHub integration (GitHub App): installations, repositories, pull requests and issues, an activity log,
-- and which employee is which GitHub user. Part of the "API Integrations" feature.

CREATE TABLE github_installations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  installation_id bigint NOT NULL UNIQUE,                   -- GitHub's id; one company per installation
  account_login   text NOT NULL,
  account_type    text NOT NULL DEFAULT 'User',
  suspended_at    timestamptz,
  last_synced_at  timestamptz,
  created_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE github_repos (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  repo_id         bigint NOT NULL,
  full_name       text NOT NULL,
  private         boolean NOT NULL DEFAULT true,
  html_url        text NOT NULL,
  default_branch  text NOT NULL DEFAULT 'main',
  project_id      uuid,
  issues_to_tasks boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, repo_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id)
);
CREATE INDEX github_repos_project_idx ON github_repos(tenant_id, project_id);

CREATE TABLE github_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  repo_id         bigint NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('PR','ISSUE')),
  number          int NOT NULL,
  title           text NOT NULL,
  state           text NOT NULL CHECK (state IN ('OPEN','CLOSED','MERGED')),
  draft           boolean NOT NULL DEFAULT false,
  author_login    text,
  assignee_logins text[] NOT NULL DEFAULT '{}',
  reviewer_logins text[] NOT NULL DEFAULT '{}',
  labels          text[] NOT NULL DEFAULT '{}',
  url             text NOT NULL,
  head_ref        text,
  additions       int,
  deletions       int,
  opened_at       timestamptz NOT NULL,
  closed_at       timestamptz,
  merged_at       timestamptz,
  task_id         uuid,
  task_from_issue boolean NOT NULL DEFAULT false,           -- the task was created from this issue
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, repo_id, kind, number),
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks(tenant_id, id) ON DELETE SET NULL (task_id)
);
CREATE INDEX github_items_task_idx ON github_items(tenant_id, task_id) WHERE task_id IS NOT NULL;
CREATE INDEX github_items_open_idx ON github_items(tenant_id, repo_id, kind, state);

CREATE TABLE github_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  repo_id         bigint NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('PR_OPENED','PR_MERGED','PR_CLOSED','REVIEW','ISSUE_OPENED','ISSUE_CLOSED','PUSH','RELEASE')),
  actor_login     text,
  number          int,
  title           text,
  url             text,
  commits         int NOT NULL DEFAULT 0,
  occurred_at     timestamptz NOT NULL,
  dedupe_key      text NOT NULL,                            -- the same GitHub event is stored once (webhook retries, re-syncs)
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, dedupe_key)
);
CREATE INDEX github_events_time_idx ON github_events(tenant_id, occurred_at DESC);
CREATE INDEX github_events_actor_idx ON github_events(tenant_id, actor_login, occurred_at DESC);
CREATE INDEX github_events_repo_idx ON github_events(tenant_id, repo_id, occurred_at DESC);

CREATE TABLE github_identities (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  employee_id     uuid NOT NULL,
  login           text NOT NULL CHECK (login ~ '^[a-z0-9](?:[a-z0-9-]{0,38})$'),  -- stored lower-case
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, login),
  UNIQUE (tenant_id, employee_id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees(tenant_id, id) ON DELETE CASCADE
);

-- Task activity can record GitHub links and status changes made by GitHub.
ALTER TABLE task_activity DROP CONSTRAINT IF EXISTS task_activity_kind_check;
ALTER TABLE task_activity ADD CONSTRAINT task_activity_kind_check
  CHECK (kind IN ('CREATED','COMMENT','STATUS','PROGRESS','ASSIGNED','EDITED','REPORT','GITHUB'));

-- ------------------------------------------------------------------ row-level security
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['github_installations','github_repos','github_items','github_events','github_identities'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO hrms_app
                     USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())$p$, tbl);
    EXECUTE format('CREATE POLICY owner_all ON %I FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true)', tbl);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON github_installations, github_repos, github_items, github_events, github_identities TO hrms_app, hrms_system;
