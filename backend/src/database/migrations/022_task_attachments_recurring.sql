-- Task attachments (stored in files with owner_type 'TASK_ATTACHMENT') are logged in the activity trail.
ALTER TABLE task_activity DROP CONSTRAINT IF EXISTS task_activity_kind_check;
ALTER TABLE task_activity ADD CONSTRAINT task_activity_kind_check
  CHECK (kind IN ('CREATED','COMMENT','STATUS','PROGRESS','ASSIGNED','EDITED','REPORT','GITHUB','ATTACHMENT'));

ALTER TABLE files DROP CONSTRAINT files_owner_type_check;
ALTER TABLE files ADD CONSTRAINT files_owner_type_check
  CHECK (owner_type IN ('EMPLOYEE_DOCUMENT','EMPLOYEE_PHOTO','COMPANY_POLICY','LEAVE_ATTACHMENT','EXPENSE_RECEIPT',
                        'CANDIDATE_CV','HELPDESK_ATTACHMENT','TRAINING_CERTIFICATE','TASK_ATTACHMENT','OTHER'));

-- Recurring tasks: a template that creates a new task on a schedule (every N days, weeks on chosen weekdays, or months on a day).
CREATE TABLE task_recurrences (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title           text NOT NULL,
  description     text,
  assignee_id     uuid NOT NULL,
  project_id      uuid,
  priority        text NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('URGENT','HIGH','MEDIUM','LOW')),
  estimate_hours  numeric(6,2),
  requires_review boolean NOT NULL DEFAULT false,
  tags            text[] NOT NULL DEFAULT '{}',
  checklist       text[] NOT NULL DEFAULT '{}',
  frequency       text NOT NULL CHECK (frequency IN ('DAILY','WEEKLY','MONTHLY')),
  every_n         int NOT NULL DEFAULT 1 CHECK (every_n BETWEEN 1 AND 52),
  weekdays        text[] NOT NULL DEFAULT '{}',        -- WEEKLY: SUN..SAT; DAILY: working days to use (empty = every day)
  month_day       int CHECK (month_day BETWEEN 1 AND 32), -- MONTHLY; a day past the month's end means its last day
  month_calendar  text NOT NULL DEFAULT 'BS' CHECK (month_calendar IN ('BS','AD')), -- MONTHLY: Bikram Sambat or Gregorian months
  due_after_days  int NOT NULL DEFAULT 0 CHECK (due_after_days BETWEEN 0 AND 365),
  starts_on       date NOT NULL,
  ends_on         date,
  next_run_on     date,                                -- null once it has ended
  last_run_on     date,
  runs            int NOT NULL DEFAULT 0,
  active          boolean NOT NULL DEFAULT true,
  created_by      uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, assignee_id) REFERENCES employees(tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id)
);
CREATE INDEX task_recurrences_due_idx ON task_recurrences(tenant_id, next_run_on) WHERE active AND deleted_at IS NULL;

ALTER TABLE tasks ADD COLUMN recurrence_id uuid;
ALTER TABLE tasks ADD CONSTRAINT tasks_recurrence_fk FOREIGN KEY (tenant_id, recurrence_id) REFERENCES task_recurrences(tenant_id, id);
-- One task per schedule per day, even if the job runs twice.
CREATE UNIQUE INDEX tasks_recurrence_once ON tasks(tenant_id, recurrence_id, start_on) WHERE recurrence_id IS NOT NULL;

ALTER TABLE task_recurrences ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_recurrences FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON task_recurrences FOR ALL TO hrms_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY owner_all ON task_recurrences FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_recurrences TO hrms_app, hrms_system;
