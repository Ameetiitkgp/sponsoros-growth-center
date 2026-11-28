
-- Test harness (Supabase-only, needs pg_net). Skipped on a plain local Postgres replay.
create schema if not exists gc_test;
create table if not exists gc_test.calls (id bigserial primary key, label text, body jsonb, request_id bigint, created_at timestamptz default now());
create or replace function gc_test.call(p_label text, p_body jsonb) returns bigint language plpgsql as $$
declare rid bigint;
begin
  select net.http_post(url := 'https://vcuiutyfuuwgubfyvtjo.supabase.co/functions/v1/growth-center', body := p_body,
                       headers := '{"Content-Type":"application/json"}'::jsonb, timeout_milliseconds := 120000) into rid;
  insert into gc_test.calls (label, body, request_id) values (p_label, p_body, rid);
  return rid;
end $$;
create or replace view gc_test.results as
  select c.id, c.label, r.status_code, r.timed_out, r.error_msg, r.content::jsonb as response, c.body, c.created_at
  from gc_test.calls c left join net._http_response r on r.id = c.request_id;
revoke all on schema gc_test from anon, authenticated;
revoke all on schema gc from anon, authenticated;
revoke all on schema src from anon, authenticated;
