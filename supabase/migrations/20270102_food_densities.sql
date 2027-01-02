-- food_densities: grams per ml of a food as it sits in a plate or box (air between pieces included), estimated once by
-- the AI per food name and shared by everyone. Used by the manual food sheet: serving tool volume x fullness x density.
-- Without this table the app keeps working: each server instance remembers its answers in memory only.
-- Idempotent: safe to run more than once.

create table if not exists public.food_densities (
  food_key text primary key check (char_length(food_key) between 2 and 80),
  grams_per_ml numeric not null check (grams_per_ml between 0.01 and 2),
  model text,
  created_at timestamptz not null default now()
);

alter table public.food_densities enable row level security;
revoke all on public.food_densities from anon, authenticated;
grant select, insert, update on public.food_densities to service_role;
