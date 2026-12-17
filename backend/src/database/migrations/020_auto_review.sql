-- Automatic review: a project can let tasks sent for review be checked and approved without waiting for a person
-- (AI review against the task's "Done when", the checklist, notes and the pull request), and let tasks finish by
-- themselves when every step is ticked or the pull request is merged.
ALTER TABLE projects ADD COLUMN auto_review boolean NOT NULL DEFAULT false;
ALTER TABLE projects ADD COLUMN auto_review_hours int NOT NULL DEFAULT 24 CHECK (auto_review_hours BETWEEN 1 AND 720);
ALTER TABLE tasks ADD COLUMN review_requested_at timestamptz;
ALTER TABLE tasks ADD COLUMN ai_reviewed_at timestamptz;
UPDATE tasks SET review_requested_at = updated_at WHERE status = 'IN_REVIEW';
CREATE INDEX tasks_review_idx ON tasks(tenant_id, status, review_requested_at) WHERE status = 'IN_REVIEW';
