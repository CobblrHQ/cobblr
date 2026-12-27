-- What a model record's 3MF said when it was read: the filament it asks for
-- (one entry per slot: material, colour, grams), and, for a model kept from a
-- MakerWorld print, the design number that links every later print of the
-- same design to it. One row per record and file; a re-read replaces it.
create table if not exists digifab_models (
  source_module text not null,
  source_id     text not null,
  file_id       text not null,
  needs         jsonb not null default '[]'::jsonb,
  read_at       timestamptz not null default now(),
  primary key (source_module, source_id, file_id)
);

create table if not exists digifab_model_designs (
  design_id     text primary key,
  source_module text not null,
  source_id     text not null,
  kept_at       timestamptz not null default now()
);
