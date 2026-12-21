-- AI manager (company setting work.ai_manager): twice a working day, and on demand, the AI reads the team's work and
-- writes a brief (headline, risks, actions). In autopilot mode it applies the actions itself (reassign a task that has
-- not started, move a due date, change a priority, follow up with the assignee); each one is logged on the task and
-- can be undone. In suggest mode a manager applies them.
CREATE TABLE ai_manager_briefs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  brief_date  date NOT NULL,
  slot        text NOT NULL,                  -- MORNING, AFTERNOON or MANUAL-<time>
  created_by  uuid,                           -- the user who asked for it (manual runs)
  content     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brief_date, slot)
);
CREATE INDEX ai_manager_briefs_recent_idx ON ai_manager_briefs(tenant_id, created_at DESC);

ALTER TABLE ai_manager_briefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_manager_briefs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_manager_briefs FOR ALL TO hrms_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY owner_all ON ai_manager_briefs FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_manager_briefs TO hrms_app, hrms_system;
