-- Rate limiter regression test (exact sliding window, gc_25). Runs inside a transaction that is rolled back.
-- A  steady burst: 200 calls on a fresh bucket, limit 60            -> exactly 60 allowed, 60 stored (rejections not counted)
-- B  boundary burst (the audit defect): 60 calls already accepted 2 seconds ago, then 60 more now -> 0 allowed
-- C  partial window: 40 accepted 30 s ago, then 60 more now          -> exactly 20 allowed
-- D  aged out: 60 accepted 61 s ago (outside the window), 60 now     -> exactly 60 allowed
-- E  retry_after on a rejection in case C is 30 s (when the 40 old calls leave the window)
begin;
create temp table rl_res (case_name text, allowed int, expected int, pass boolean);
do $$
declare i int; ok int; s bigint := floor(extract(epoch from clock_timestamp())); r jsonb;
begin
  ok := 0; for i in 1..200 loop if (gc.rl_hit('test:A', 60, 60)->>'ok')::boolean then ok := ok + 1; end if; end loop;
  insert into rl_res values ('A steady 200 calls', ok, 60, ok = 60 and (select sum(n) from gc.rate_hits where bucket = 'test:A') = 60);

  insert into gc.rate_hits values ('test:B', s - 2, 60);
  ok := 0; for i in 1..60 loop if (gc.rl_hit('test:B', 60, 60)->>'ok')::boolean then ok := ok + 1; end if; end loop;
  insert into rl_res values ('B 60 two seconds ago, 60 now', ok, 0, ok = 0);

  insert into gc.rate_hits values ('test:C', s - 30, 40);
  ok := 0; for i in 1..60 loop r := gc.rl_hit('test:C', 60, 60); if (r->>'ok')::boolean then ok := ok + 1; end if; end loop;
  insert into rl_res values ('C 40 thirty seconds ago, 60 now', ok, 20, ok = 20);
  insert into rl_res values ('E retry_after in case C (s)', (r->>'retry_after')::int, 30, (r->>'retry_after')::int between 29 and 31);

  insert into gc.rate_hits values ('test:D', s - 61, 60);
  ok := 0; for i in 1..60 loop if (gc.rl_hit('test:D', 60, 60)->>'ok')::boolean then ok := ok + 1; end if; end loop;
  insert into rl_res values ('D 60 sixty-one seconds ago, 60 now', ok, 60, ok = 60 and not exists (select 1 from gc.rate_hits where bucket = 'test:D' and win = s - 61));
end $$;
select * from rl_res order by case_name;
rollback;
