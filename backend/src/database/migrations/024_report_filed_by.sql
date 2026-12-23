-- An administrator can file a daily report for an employee (permission work_reports:manage). filed_by is the user who
-- wrote it; null means the employee wrote it.
ALTER TABLE work_reports ADD COLUMN filed_by uuid;
ALTER TABLE work_reports ADD CONSTRAINT work_reports_filed_by_fk FOREIGN KEY (tenant_id, filed_by) REFERENCES users(tenant_id, id);
