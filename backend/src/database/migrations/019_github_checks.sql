-- Pull request checks (CI) and review state, so a task shows whether its pull request passes and who reviewed it.
ALTER TABLE github_items ADD COLUMN head_sha text;
ALTER TABLE github_items ADD COLUMN checks_state text CHECK (checks_state IN ('pending','success','failure'));
ALTER TABLE github_items ADD COLUMN checks jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE github_items ADD COLUMN review_state text CHECK (review_state IN ('approved','changes_requested','commented'));
ALTER TABLE github_items ADD COLUMN reviewed_by text;
CREATE INDEX github_items_sha_idx ON github_items(tenant_id, repo_id, head_sha);
