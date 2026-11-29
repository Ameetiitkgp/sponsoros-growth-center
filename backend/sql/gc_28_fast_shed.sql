-- gc_28: shed excess load faster (idempotent). Rollback: re-run the gc.take_slot definition from gc_27 (default 2000).
-- Soak test on v17 (10 min, 4 req/s, worst-case mix): no timeouts at the client and health always ok, but 593 of the
-- 503 responses took 5 s or more. Requests that could not get a slot still waited up to 2 s inside the database (after
-- waiting for a pooled connection), so even a refusal was slow. A slot wait of 300 ms is enough to absorb jitter.
create or replace function gc.take_slot(p_class text, p_slots integer, p_wait_ms integer default 300)
returns integer language plpgsql set search_path = gc, pg_temp as $$
declare k integer := hashtext('gc.slot:' || p_class); waited integer := 0; i integer;
begin
  loop
    for i in 1..p_slots loop
      if pg_try_advisory_xact_lock(k, i) then return i; end if;
    end loop;
    exit when waited >= p_wait_ms;
    perform pg_sleep(0.05); waited := waited + 50;
  end loop;
  raise exception 'The service is busy (all % slots in use). Please retry in a moment.', p_class using errcode = '55P03';
end $$;
revoke all on function gc.take_slot(text, integer, integer) from public, anon, authenticated;
