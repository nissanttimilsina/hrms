-- Task order inside a project: each task gets a serial number in its project (1, 2, 3 ...), so a project
-- with the code MJ shows its tasks as MJ-1, MJ-2 ... in the order they should be done, instead of one
-- company-wide number (T-110, T-130). Tasks without a project are numbered on their own the same way.
ALTER TABLE tasks ADD COLUMN seq int;

-- Existing tasks: planned start first, then due date, then the order they were created in.
UPDATE tasks t SET seq = o.rn
FROM (
  SELECT id, row_number() OVER (
    PARTITION BY tenant_id, project_id
    ORDER BY start_on NULLS LAST, due_on NULLS LAST, number
  ) AS rn
  FROM tasks
  WHERE deleted_at IS NULL
) o
WHERE t.id = o.id;

CREATE INDEX tasks_project_seq_idx ON tasks(tenant_id, project_id, seq);
