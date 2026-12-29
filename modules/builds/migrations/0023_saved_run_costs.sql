-- Saved runs acquire their costs when the draw finishes, not on insert.
-- manual recovery if this fails partway: rerun this migration in its transaction.
drop trigger if exists builds_cost_changed on builds_runs;
drop trigger if exists builds_cost_inserted on builds_runs;
create trigger builds_cost_inserted after insert on builds_runs
  for each row when (jsonb_path_exists(new.consumed, '$[*].unit_cost')) execute function builds_cost_changed();
create trigger builds_cost_changed after update of consumed on builds_runs
  for each row when (old.consumed is distinct from new.consumed and jsonb_path_exists(new.consumed, '$[*].unit_cost')) execute function builds_cost_changed();
