alter table builds_floor_settings add column if not exists markup_pct numeric not null default 0 check (markup_pct >= 0 and markup_pct <= 10000);
