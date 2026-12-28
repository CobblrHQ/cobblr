-- workforce: workers, crews, shifts, pay codes, the clock and the time spent on operations.

-- Names sort the way people count and read (byName in the queries).
do $$
begin
  if not exists (select 1 from pg_collation where collname = 'cobblr_natural' and collnamespace = 'public'::regnamespace) then
    begin
      create collation public.cobblr_natural (provider = icu, locale = 'und-u-kn-true');
    exception
      when duplicate_object then null;
      when others then
        begin
          create collation public.cobblr_natural from "C";
        exception when duplicate_object then null;
        end;
    end;
  end if;
end $$;

CREATE TABLE workforce_pay_codes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code       text NOT NULL,
  name       text NOT NULL,
  multiplier numeric NOT NULL DEFAULT 1 CHECK (multiplier >= 0),
  archived   boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX workforce_pay_codes_code_unique ON workforce_pay_codes (lower(btrim(code)));

CREATE TABLE workforce_crews (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  notes      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- An end_time before start_time is an overnight shift.
CREATE TABLE workforce_shifts (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 text NOT NULL,
  start_time           time NOT NULL,
  end_time             time NOT NULL,
  unpaid_break_minutes integer NOT NULL DEFAULT 0 CHECK (unpaid_break_minutes >= 0),
  days                 integer[] NOT NULL DEFAULT '{}',
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workforce_workers (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL,
  employee_no         text,
  badge_code          text,
  pin_hash            text,
  user_id             uuid,
  -- The workspace's own entry for this person (People list). The name is read from it, never typed twice.
  person_id           uuid,
  crew_id             uuid REFERENCES workforce_crews (id) ON DELETE SET NULL,
  shift_id            uuid REFERENCES workforce_shifts (id) ON DELETE SET NULL,
  default_pay_code_id uuid REFERENCES workforce_pay_codes (id) ON DELETE SET NULL,
  active              boolean NOT NULL DEFAULT true,
  notes               text,
  metadata            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX workforce_workers_employee_no_unique ON workforce_workers (lower(btrim(employee_no))) WHERE employee_no IS NOT NULL;
CREATE UNIQUE INDEX workforce_workers_badge_unique ON workforce_workers (lower(btrim(badge_code))) WHERE badge_code IS NOT NULL;
CREATE UNIQUE INDEX workforce_workers_user_unique ON workforce_workers (user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX workforce_workers_person_unique ON workforce_workers (person_id) WHERE person_id IS NOT NULL;

CREATE TABLE workforce_skills (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_id  uuid NOT NULL REFERENCES workforce_workers (id) ON DELETE CASCADE,
  skill      text NOT NULL,
  issued_on  date,
  expires_on date,
  notes      text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX workforce_skills_worker_skill_unique ON workforce_skills (worker_id, lower(skill));

-- At most one open entry per worker, and nobody leaves before they arrive.
CREATE TABLE workforce_clock_entries (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_id      uuid NOT NULL REFERENCES workforce_workers (id) ON DELETE RESTRICT,
  clocked_in_at  timestamptz NOT NULL DEFAULT now(),
  clocked_out_at timestamptz,
  pay_code_id    uuid REFERENCES workforce_pay_codes (id) ON DELETE SET NULL,
  source         text NOT NULL DEFAULT 'station' CHECK (source IN ('station', 'phone', 'admin')),
  note           text,
  edited_by      uuid,
  edited_at      timestamptz,
  CONSTRAINT workforce_clock_out_after_in CHECK (clocked_out_at IS NULL OR clocked_out_at >= clocked_in_at)
);
CREATE UNIQUE INDEX workforce_clock_one_open ON workforce_clock_entries (worker_id) WHERE clocked_out_at IS NULL;
CREATE INDEX workforce_clock_worker_time ON workforce_clock_entries (worker_id, clocked_in_at);
CREATE INDEX workforce_clock_time ON workforce_clock_entries (clocked_in_at);

-- Every correction, kept for good: rows are written once and never changed.
CREATE TABLE workforce_clock_changes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id        uuid NOT NULL,
  worker_id       uuid NOT NULL,
  before          jsonb NOT NULL,
  after           jsonb NOT NULL,
  reason          text NOT NULL,
  changed_by      uuid,
  changed_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workforce_clock_changes_entry ON workforce_clock_changes (entry_id, changed_at);

CREATE FUNCTION workforce_clock_changes_are_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'workforce_clock_changes rows are append-only';
END $$;
CREATE TRIGGER workforce_clock_changes_final BEFORE UPDATE OR DELETE ON workforce_clock_changes
  FOR EACH ROW EXECUTE FUNCTION workforce_clock_changes_are_final();

CREATE TABLE workforce_operation_time (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_id       uuid NOT NULL REFERENCES workforce_workers (id) ON DELETE RESTRICT,
  source_event_id text NOT NULL UNIQUE,
  job_id          text,
  job_no          text,
  operation_id    text,
  operation_name  text,
  kind            text,
  minutes         numeric NOT NULL DEFAULT 0,
  ended_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workforce_operation_time_worker ON workforce_operation_time (worker_id, ended_at);

CREATE TABLE workforce_settings (
  id                            integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  daily_overtime_after_minutes  integer DEFAULT 480 CHECK (daily_overtime_after_minutes >= 0),
  weekly_overtime_after_minutes integer DEFAULT 2400 CHECK (weekly_overtime_after_minutes >= 0),
  week_starts_on                integer NOT NULL DEFAULT 1 CHECK (week_starts_on BETWEEN 0 AND 6),
  overtime_pay_code_id          uuid REFERENCES workforce_pay_codes (id) ON DELETE SET NULL,
  updated_at                    timestamptz NOT NULL DEFAULT now()
);
INSERT INTO workforce_settings (id) VALUES (1) ON CONFLICT DO NOTHING;

-- Wrong PINs, kept in the database so a restart does not reset the limit.
CREATE TABLE workforce_pin_failures (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_key text NOT NULL,
  failed_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workforce_pin_failures_key ON workforce_pin_failures (employee_key, failed_at);
