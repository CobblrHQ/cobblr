alter table workforce_clock_entries add column unpaid_break_minutes integer not null default 0;
update workforce_clock_entries e
set unpaid_break_minutes = coalesce((select s.unpaid_break_minutes from workforce_workers w left join workforce_shifts s on s.id = w.shift_id where w.id = e.worker_id), 0);
