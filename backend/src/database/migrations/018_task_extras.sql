-- Tasks: "waiting on" links between tasks, tick-box checklists, and time recorded with a Start/Stop timer.

CREATE TABLE task_dependencies (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  task_id        uuid NOT NULL,                 -- this task ...
  depends_on_id  uuid NOT NULL,                 -- ... waits for this one to be done
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (task_id, depends_on_id),
  CHECK (task_id <> depends_on_id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, depends_on_id) REFERENCES tasks(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX task_dependencies_on_idx ON task_dependencies(tenant_id, depends_on_id);

CREATE TABLE task_checklist_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  task_id     uuid NOT NULL,
  title       text NOT NULL,
  done        boolean NOT NULL DEFAULT false,
  done_at     timestamptz,
  done_by     uuid,
  sort        int NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX task_checklist_task_idx ON task_checklist_items(tenant_id, task_id, sort);

CREATE TABLE task_time_entries (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  task_id      uuid NOT NULL,
  employee_id  uuid NOT NULL,
  started_at   timestamptz NOT NULL,
  ended_at     timestamptz,                     -- null while the timer runs
  minutes      int,                             -- set when stopped
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (ended_at IS NULL OR ended_at >= started_at),
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees(tenant_id, id)
);
CREATE INDEX task_time_task_idx ON task_time_entries(tenant_id, task_id);
CREATE INDEX task_time_emp_idx ON task_time_entries(tenant_id, employee_id, started_at);
-- One running timer per person.
CREATE UNIQUE INDEX task_time_one_running ON task_time_entries(tenant_id, employee_id) WHERE ended_at IS NULL;

ALTER TABLE tasks ADD COLUMN tracked_minutes int NOT NULL DEFAULT 0;

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['task_dependencies','task_checklist_items','task_time_entries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO hrms_app
                     USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())$p$, tbl);
    EXECUTE format('CREATE POLICY owner_all ON %I FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true)', tbl);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON task_dependencies, task_checklist_items, task_time_entries TO hrms_app, hrms_system;
