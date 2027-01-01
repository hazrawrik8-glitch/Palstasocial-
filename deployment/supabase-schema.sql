-- Run in Supabase SQL Editor. The application uses the service_role key server-side.
create table if not exists public.palsta_state (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.palsta_state enable row level security;
-- Intentionally no anon/authenticated policies. Never expose service_role credentials.
