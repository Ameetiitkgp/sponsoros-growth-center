-- Operations regression (28 Nov audit). Run in the Supabase SQL editor; every "r" should match the expectation in "t".
-- Needs gc_test.try_sql (below) and two proposals created first:
--   select gc.cmd_propose('audit-ops-p2','create_task','{"title":"t","owner_id":"T02","due_on":"2025-03-20"}','test','{}')->>'proposal_id';
-- Concurrent cases (3 simultaneous approvals of one proposal, 2 simultaneous edits of one deal) are fired through the API with
-- gc_test.call(...) x N in one statement, then `select net.wake()`; expected: exactly 1 approval succeeds (others 400 "already
-- approved"), exactly 1 task exists, both edits are stored and the one written last is the current value.
create or replace function gc_test.try_sql(q text) returns text language plpgsql as $$
declare r text;
begin
  execute q into r;
  return 'OK ' || coalesce(left(r, 160), '');
exception when others then
  return 'ERROR ' || left(sqlerrm, 160);
end $$;

-- replace :pid with the proposal id created above
select 1 s, 'approve #1 -> OK' t, gc_test.try_sql($q$select gc.cmd_decide('audit-ops-p2', :'pid', 'approve')::text$q$) r
union all select 2, 'approve #2 -> ERROR already approved', gc_test.try_sql($q$select gc.cmd_decide('audit-ops-p2', :'pid', 'approve')::text$q$)
union all select 3, 'reject after approve -> ERROR', gc_test.try_sql($q$select gc.cmd_decide('audit-ops-p2', :'pid', 'reject')::text$q$)
union all select 4, 'approve from another workspace -> ERROR not found', gc_test.try_sql($q$select gc.cmd_decide('audit-ops-zz', :'pid', 'approve')::text$q$)
union all select 5, 'undo approval -> OK, task hidden', gc_test.try_sql($q$select gc.cmd_decide('audit-ops-p2', :'pid', 'undo')::text$q$)
union all select 6, 'undo again -> ERROR', gc_test.try_sql($q$select gc.cmd_decide('audit-ops-p2', :'pid', 'undo')::text$q$)
order by 1;

-- Deal edit, undo from another workspace (must fail), undo, reset, isolation
select gc.cmd_edit_deal('audit-ops-e2', 'O001', '2025-03-15', 'partner_confirmed', null, 250000, null, 'audit test', 'user');
select 'foreign undo -> ERROR' t, gc_test.try_sql(format($q$select gc.cmd_undo('audit-ops-zz', %s, 'user')::text$q$, (select max(id) from gc.audit where ws = 'audit-ops-e2'))) r
union all select 'other workspace unchanged -> 1505000', gc.kpis('audit-ops-fresh2', '2025-03-15')->>'confirmed_value'
union all select 'edited workspace -> 1555000', gc.kpis('audit-ops-e2', '2025-03-15')->>'confirmed_value'
union all select 'undo -> OK', gc_test.try_sql(format($q$select gc.cmd_undo('audit-ops-e2', %s, 'user')::text$q$, (select max(id) from gc.audit where ws = 'audit-ops-e2' and action <> 'undo')))
union all select 'after undo -> 1505000', gc.kpis('audit-ops-e2', '2025-03-15')->>'confirmed_value'
union all select 'reset -> OK', gc_test.try_sql($q$select gc.cmd_reset('audit-ops-e2')::text$q$);
