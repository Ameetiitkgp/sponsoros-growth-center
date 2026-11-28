-- Development helpers found only in the live database (not part of any migration). Saved here for reference; NOT applied by replay_local.sh.
-- Both are service-role only. Safe to drop:  drop function gc._t(text); drop function gc._selftest();  (neither is referenced by code or CI)
CREATE OR REPLACE FUNCTION gc._t(p text)
 RETURNS numeric
 LANGUAGE plpgsql
 SET search_path TO 'gc', 'src', 'public', 'extensions', 'net', 'pg_temp'
AS $function$ declare t0 timestamptz := clock_timestamp(); x jsonb; begin execute p into x; return round(extract(epoch from clock_timestamp()-t0)*1000); end $function$;

CREATE OR REPLACE FUNCTION gc._selftest()
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'gc', 'src', 'public', 'extensions', 'net', 'pg_temp'
AS $function$
declare pid uuid; r jsonb; out jsonb := '{}';
begin
  perform gc.cmd_reset('test-ws-0001');
  r := gc.cmd_edit_deal('test-ws-0001','O001','2025-04-20', null, null, 250000);
  out := out || jsonb_build_object('edit_apr20', gc.kpis('test-ws-0001','2025-04-20')->>'confirmed_value', 'base_apr20', gc.kpis('','2025-04-20')->>'confirmed_value', 'edit_mar31_unaffected', gc.kpis('test-ws-0001','2025-03-31')->>'confirmed_value');
  perform gc.cmd_undo('test-ws-0001', (r->>'audit_id')::bigint);
  out := out || jsonb_build_object('after_undo', gc.kpis('test-ws-0001','2025-04-20')->>'confirmed_value');
  pid := (gc.cmd_propose('test-ws-0001','create_task','{"title":"Pause cold email and move hours to warm intros","owner_id":"T02","due_on":"2025-03-20","priority":"high","campaign_id":"SC01"}','test','{}')->>'proposal_id')::uuid;
  perform gc.cmd_decide('test-ws-0001', pid, 'approve');
  out := out || jsonb_build_object('tasks_after_approve', (select count(*) from gc.tasks where ws='test-ws-0001'));
  perform gc.cmd_decide('test-ws-0001', pid, 'undo');
  out := out || jsonb_build_object('tasks_after_undo', (select count(*) from gc.tasks where ws='test-ws-0001'), 'proposal_status', (select status from gc.proposals where proposal_id=pid));
  perform gc.cmd_upsert_campaign('test-ws-0001','SC01','{"status":"paused"}');
  perform gc.cmd_set_rule('test-ws-0001','R1', 3, 2, 50);
  perform gc.cmd_set_setting('test-ws-0001','cash_target_base','2500000');
  r := gc.cmd_add_opportunity('test-ws-0001','Zenith Fintech','SC02','cash','partner_confirmed',300000,null,'T01','2025-03-10','Fintech');
  out := out || jsonb_build_object('new_opp', r->>'opportunity_id', 'conf_mar15_with_new', gc.kpis('test-ws-0001','2025-03-15')->>'confirmed_deals', 'cash_signed_mar15', gc.kpis('test-ws-0001','2025-03-15')->>'sim_cash_signed',
     'target', gc.kpis('test-ws-0001','2025-03-15')->>'cash_target_base', 'email_R1_with_edited_rule', (select status from gc.evaluate_rules('test-ws-0001','2025-03-15') where rule_id='R1' and campaign_id='SC01'),
     'email_status', (select status from gc.u_campaigns('test-ws-0001') where campaign_id='SC01'));
  perform gc.cmd_reset('test-ws-0001');
  out := out || jsonb_build_object('after_reset_conf', gc.kpis('test-ws-0001','2025-03-15')->>'confirmed_deals', 'after_reset_target', gc.kpis('test-ws-0001','2025-03-15')->>'cash_target_base');
  begin perform gc.cmd_edit_deal('test-ws-0001','O001','2025-04-20','partner_confirmed', null, 0); out := out || '{"neg_test":"FAILED to reject"}';
  exception when others then out := out || jsonb_build_object('neg_test_rejected', sqlerrm); end;
  begin perform gc.cmd_edit_deal('BAD WS','O001','2025-04-20'); exception when others then out := out || jsonb_build_object('bad_ws_rejected', sqlerrm); end;
  return out;
end $function$;
