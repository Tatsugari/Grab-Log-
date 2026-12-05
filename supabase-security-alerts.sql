-- Run in Supabase SQL Editor
create table if not exists security_alerts (
  id uuid primary key default gen_random_uuid(),
  alert_key text not null,
  severity text not null default 'critical',
  alert_type text not null default 'theft',
  title text not null,
  description text not null default '',
  tool_id text,
  slot_name text,
  status text not null default 'active',
  repeat_count int not null default 1,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  resolved_at timestamptz,
  raw_message text
);

create index if not exists security_alerts_status_last_seen_idx
  on security_alerts (status, last_seen_at desc);

create index if not exists security_alerts_active_key_idx
  on security_alerts (alert_key)
  where status = 'active';

alter table security_alerts enable row level security;
drop policy if exists "allow all security_alerts" on security_alerts;
create policy "allow all security_alerts" on security_alerts for all using (true) with check (true);
