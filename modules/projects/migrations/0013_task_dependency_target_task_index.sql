-- Deleting a task looks for the dependencies that wait on it by
-- depends_on_task_id; only task_id was indexed, so each delete read the whole
-- table (DATA-26). Index only.
CREATE INDEX IF NOT EXISTS projects_task_deps_depends_on_idx ON projects_task_dependencies (depends_on_task_id);
