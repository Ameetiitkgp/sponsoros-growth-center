
create or replace function gc._ws_ok(p_ws text) returns void language plpgsql immutable as $$
begin if p_ws is null or p_ws !~ '^[a-z0-9-]{8,64}$' then raise exception 'invalid workspace id'; end if; end $$;

create or replace function gc._audit(p_ws text, p_actor text, p_action text, p_entity text, p_entity_id text, p_before jsonb, p_after jsonb, p_proposal uuid default null)
returns bigint language sql as $$
  insert into gc.audit (ws, actor, action, entity, entity_id, before, after, proposal_id) values (p_ws, p_actor, p_action, p_entity, p_entity_id, p_before, p_after, p_proposal) returning id $$;

-- Edit a deal: appends a new full-state version (CRM semantics) effective at the end of p_effective_date
create or replace function gc.cmd_edit_deal(p_ws text, p_opportunity_id text, p_effective_date date, p_stage text default null, p_proposed bigint default null,
  p_confirmed bigint default null, p_owner_id text default null, p_note text default null, p_actor text default 'user', p_proposal uuid default null)
returns jsonb language plpgsql as $$
declare cur record; v_stage text; v_prop bigint; v_conf bigint; v_owner text; v_id text; v_row gc.ws_opportunity_history; v_audit bigint;
begin
  perform gc._ws_ok(p_ws);
  select * into cur from gc.opp_state(p_ws, p_effective_date) where opportunity_id = p_opportunity_id;
  if not found then raise exception 'opportunity % does not exist (or has no stage) as of %', p_opportunity_id, p_effective_date; end if;
  v_stage := coalesce(p_stage, cur.stage);
  if v_stage not in ('prospecting','contacted','proposal_sent','negotiating','partner_confirmed','lost','withdrawn') then raise exception 'invalid stage %', v_stage; end if;
  v_prop := coalesce(p_proposed, cur.proposed_value_inr);
  v_conf := case when v_stage = 'partner_confirmed' then coalesce(p_confirmed, nullif(cur.confirmed_value_inr,0), v_prop) else 0 end;
  if v_prop < 0 or v_conf < 0 then raise exception 'values must be >= 0'; end if;
  if v_stage = 'partner_confirmed' and v_conf = 0 then raise exception 'a confirmed partnership needs a confirmed value > 0'; end if;
  v_owner := coalesce(p_owner_id, cur.owner_id);
  if not exists (select 1 from gc.team where owner_id = v_owner) then raise exception 'unknown owner %', v_owner; end if;
  v_id := 'WH' || to_char(clock_timestamp(),'YYMMDDHH24MISSUS');
  insert into gc.ws_opportunity_history (ws, history_id, opportunity_id, stage, proposed_value_inr, confirmed_value_inr, owner_id, effective_at, note)
  values (p_ws, v_id, p_opportunity_id, v_stage, v_prop, v_conf, v_owner, gc.cutoff(p_effective_date) - interval '1 minute', p_note) returning * into v_row;
  v_audit := gc._audit(p_ws, p_actor, 'edit_deal', 'ws_opportunity_history', v_id, null, to_jsonb(v_row), p_proposal);
  return jsonb_build_object('audit_id', v_audit, 'history_id', v_id, 'opportunity_id', p_opportunity_id, 'brand_name', cur.brand_name,
    'before', jsonb_build_object('stage', cur.stage, 'proposed_value_inr', cur.proposed_value_inr, 'confirmed_value_inr', cur.confirmed_value_inr, 'owner_id', cur.owner_id),
    'after', jsonb_build_object('stage', v_stage, 'proposed_value_inr', v_prop, 'confirmed_value_inr', v_conf, 'owner_id', v_owner),
    'effective_at', v_row.effective_at);
end $$;

create or replace function gc.cmd_add_opportunity(p_ws text, p_brand_name text, p_campaign_id text, p_support_type text, p_stage text, p_proposed bigint,
  p_confirmed bigint, p_owner_id text, p_effective_date date, p_industry text default null, p_actor text default 'user')
returns jsonb language plpgsql as $$
declare v_brand text; v_opp text; v_hist text; v_new_brand boolean := false; v_conf bigint; v_a1 bigint; v_a2 bigint; v_a3 bigint;
begin
  perform gc._ws_ok(p_ws);
  if p_brand_name is null or length(trim(p_brand_name)) < 2 then raise exception 'brand name required'; end if;
  if not exists (select 1 from gc.u_campaigns(p_ws) where campaign_id = p_campaign_id) then raise exception 'unknown campaign %', p_campaign_id; end if;
  if p_support_type not in ('cash','in_kind') then raise exception 'support_type must be cash or in_kind'; end if;
  if p_stage not in ('prospecting','contacted','proposal_sent','negotiating','partner_confirmed','lost','withdrawn') then raise exception 'invalid stage'; end if;
  if not exists (select 1 from gc.team where owner_id = p_owner_id) then raise exception 'unknown owner %', p_owner_id; end if;
  select brand_id into v_brand from gc.u_brands(p_ws) where lower(brand_name) = lower(trim(p_brand_name)) limit 1;
  if v_brand is null then
    v_brand := 'WB' || to_char(clock_timestamp(),'YYMMDDHH24MISSUS'); v_new_brand := true;
    insert into gc.ws_brands values (p_ws, v_brand, trim(p_brand_name), p_industry, p_owner_id, gc.cutoff(p_effective_date) - interval '2 minutes');
    v_a1 := gc._audit(p_ws, p_actor, 'add_brand', 'ws_brands', v_brand, null, (select to_jsonb(b) from gc.ws_brands b where ws=p_ws and brand_id=v_brand));
  end if;
  v_opp := 'WO' || to_char(clock_timestamp(),'YYMMDDHH24MISSUS');
  insert into gc.ws_opportunities values (p_ws, v_opp, trim(p_brand_name) || ' festival partnership', v_brand, p_campaign_id, p_support_type, gc.cutoff(p_effective_date) - interval '2 minutes');
  v_a2 := gc._audit(p_ws, p_actor, 'add_opportunity', 'ws_opportunities', v_opp, null, (select to_jsonb(o) from gc.ws_opportunities o where ws=p_ws and opportunity_id=v_opp));
  v_conf := case when p_stage = 'partner_confirmed' then coalesce(p_confirmed, p_proposed) else 0 end;
  v_hist := 'WH' || to_char(clock_timestamp(),'YYMMDDHH24MISSUS');
  insert into gc.ws_opportunity_history (ws, history_id, opportunity_id, stage, proposed_value_inr, confirmed_value_inr, owner_id, effective_at, note)
  values (p_ws, v_hist, v_opp, p_stage, coalesce(p_proposed,0), v_conf, p_owner_id, gc.cutoff(p_effective_date) - interval '1 minute', 'created in Growth Center');
  v_a3 := gc._audit(p_ws, p_actor, 'add_opportunity_version', 'ws_opportunity_history', v_hist, null, (select to_jsonb(h) from gc.ws_opportunity_history h where ws=p_ws and history_id=v_hist));
  return jsonb_build_object('opportunity_id', v_opp, 'brand_id', v_brand, 'new_brand', v_new_brand, 'history_id', v_hist, 'audit_ids', jsonb_build_array(v_a1, v_a2, v_a3));
end $$;

create or replace function gc.cmd_upsert_campaign(p_ws text, p_campaign_id text, p_fields jsonb, p_actor text default 'user', p_proposal uuid default null)
returns jsonb language plpgsql as $$
declare v_before jsonb; v_id text := p_campaign_id; v_base gc.campaigns; v_after jsonb; v_audit bigint;
begin
  perform gc._ws_ok(p_ws);
  if v_id is null then
    if coalesce(p_fields->>'campaign_name','') = '' then raise exception 'campaign_name required for a new campaign'; end if;
    v_id := 'WC' || to_char(clock_timestamp(),'YYMMDDHH24MISSUS');
  end if;
  select * into v_base from gc.campaigns where campaign_id = v_id;
  if p_campaign_id is not null and v_base.campaign_id is null and not exists (select 1 from gc.ws_campaigns where ws=p_ws and campaign_id=v_id) then
    raise exception 'unknown campaign %', v_id; end if;
  if p_fields ? 'status' and p_fields->>'status' not in ('active','paused','stopped','planned') then raise exception 'invalid status'; end if;
  if p_fields ? 'owner_id' and not exists (select 1 from gc.team where owner_id = p_fields->>'owner_id') then raise exception 'unknown owner'; end if;
  select to_jsonb(w) into v_before from gc.ws_campaigns w where ws = p_ws and campaign_id = v_id;
  insert into gc.ws_campaigns as w (ws, campaign_id, campaign_name, channel, channel_group, objective, owner_id, status, weekly_hours, planned_start_at, planned_end_at)
  values (p_ws, v_id, p_fields->>'campaign_name', p_fields->>'channel',
          coalesce(p_fields->>'channel_group', case when v_base.campaign_id is null then 'planned' end), p_fields->>'objective', p_fields->>'owner_id',
          coalesce(p_fields->>'status', case when v_base.campaign_id is null then 'planned' else 'active' end), (p_fields->>'weekly_hours')::numeric,
          (p_fields->>'planned_start_at')::timestamptz, (p_fields->>'planned_end_at')::timestamptz)
  on conflict (ws, campaign_id) do update set
    campaign_name = coalesce(excluded.campaign_name, w.campaign_name), channel = coalesce(excluded.channel, w.channel),
    channel_group = coalesce(excluded.channel_group, w.channel_group), objective = coalesce(excluded.objective, w.objective),
    owner_id = coalesce(excluded.owner_id, w.owner_id), status = case when p_fields ? 'status' then excluded.status else w.status end,
    weekly_hours = coalesce(excluded.weekly_hours, w.weekly_hours), planned_start_at = coalesce(excluded.planned_start_at, w.planned_start_at),
    planned_end_at = coalesce(excluded.planned_end_at, w.planned_end_at);
  select to_jsonb(w) into v_after from gc.ws_campaigns w where ws = p_ws and campaign_id = v_id;
  v_audit := gc._audit(p_ws, p_actor, case when v_before is null then 'create_or_override_campaign' else 'update_campaign' end, 'ws_campaigns', v_id, v_before, v_after, p_proposal);
  return jsonb_build_object('audit_id', v_audit, 'campaign_id', v_id, 'after', v_after);
end $$;

create or replace function gc.cmd_set_invoice_terms(p_ws text, p_opportunity_id text, p_advance_pct int, p_terms_days int, p_onboarding_days int, p_actor text default 'user')
returns jsonb language plpgsql as $$
declare v_before jsonb; v_after jsonb; v_audit bigint;
begin
  perform gc._ws_ok(p_ws);
  if not exists (select 1 from gc.u_opportunities(p_ws) where opportunity_id = p_opportunity_id) then raise exception 'unknown opportunity'; end if;
  select to_jsonb(t) into v_before from gc.ws_invoice_terms t where ws=p_ws and opportunity_id=p_opportunity_id;
  insert into gc.ws_invoice_terms as t values (p_ws, p_opportunity_id, p_advance_pct, p_terms_days, p_onboarding_days)
  on conflict (ws, opportunity_id) do update set advance_pct = coalesce(excluded.advance_pct, t.advance_pct), terms_days = coalesce(excluded.terms_days, t.terms_days), onboarding_days = coalesce(excluded.onboarding_days, t.onboarding_days);
  select to_jsonb(t) into v_after from gc.ws_invoice_terms t where ws=p_ws and opportunity_id=p_opportunity_id;
  v_audit := gc._audit(p_ws, p_actor, 'set_invoice_terms', 'ws_invoice_terms', p_opportunity_id, v_before, v_after);
  return jsonb_build_object('audit_id', v_audit, 'after', v_after);
end $$;

create or replace function gc.cmd_set_setting(p_ws text, p_key text, p_value jsonb, p_actor text default 'user', p_proposal uuid default null)
returns jsonb language plpgsql as $$
declare v_before jsonb; v_after jsonb; v_audit bigint;
begin
  perform gc._ws_ok(p_ws);
  if not exists (select 1 from gc.settings_default where key = p_key) then raise exception 'unknown setting %', p_key; end if;
  if p_key in ('cash_target_base','cash_target_stretch','team_hours_per_week','min_per_email_send','min_per_linkedin_send','min_per_intro','min_per_reply','min_per_meeting','sim_late_share')
     and (jsonb_typeof(p_value) <> 'number' or (p_value)::text::numeric < 0) then raise exception 'setting % needs a non-negative number', p_key; end if;
  select to_jsonb(s) into v_before from gc.ws_settings s where ws=p_ws and key=p_key;
  insert into gc.ws_settings as s values (p_ws, p_key, p_value) on conflict (ws, key) do update set value = excluded.value;
  select to_jsonb(s) into v_after from gc.ws_settings s where ws=p_ws and key=p_key;
  v_audit := gc._audit(p_ws, p_actor, 'set_setting', 'ws_settings', p_key, v_before, v_after, p_proposal);
  return jsonb_build_object('audit_id', v_audit, 'key', p_key, 'value', p_value);
end $$;

create or replace function gc.cmd_set_rule(p_ws text, p_rule_id text, p_scale numeric, p_stop numeric, p_min_sample int, p_actor text default 'user', p_proposal uuid default null)
returns jsonb language plpgsql as $$
declare v_before jsonb; v_after jsonb; v_audit bigint;
begin
  perform gc._ws_ok(p_ws);
  if not exists (select 1 from gc.rules where rule_id = p_rule_id) then raise exception 'unknown rule %', p_rule_id; end if;
  select to_jsonb(r) into v_before from gc.ws_rules r where ws=p_ws and rule_id=p_rule_id;
  insert into gc.ws_rules as r values (p_ws, p_rule_id, p_scale, p_stop, p_min_sample)
  on conflict (ws, rule_id) do update set scale_at = coalesce(excluded.scale_at, r.scale_at), stop_at = coalesce(excluded.stop_at, r.stop_at), min_sample = coalesce(excluded.min_sample, r.min_sample);
  select to_jsonb(r) into v_after from gc.ws_rules r where ws=p_ws and rule_id=p_rule_id;
  v_audit := gc._audit(p_ws, p_actor, 'set_rule', 'ws_rules', p_rule_id, v_before, v_after, p_proposal);
  return jsonb_build_object('audit_id', v_audit, 'after', v_after);
end $$;

create or replace function gc.cmd_task_upsert(p_ws text, p_task_id uuid, p_fields jsonb, p_actor text default 'user', p_proposal uuid default null)
returns jsonb language plpgsql as $$
declare v_before jsonb; v_after jsonb; v_id uuid; v_audit bigint;
begin
  perform gc._ws_ok(p_ws);
  if p_fields ? 'owner_id' and p_fields->>'owner_id' is not null and not exists (select 1 from gc.team where owner_id = p_fields->>'owner_id') then raise exception 'unknown owner %', p_fields->>'owner_id'; end if;
  if p_task_id is null then
    insert into gc.tasks (ws, title, description, owner_id, due_on, status, priority, campaign_id, opportunity_id, source, proposal_id)
    values (p_ws, p_fields->>'title', p_fields->>'description', p_fields->>'owner_id', (p_fields->>'due_on')::date, coalesce(p_fields->>'status','todo'),
            coalesce(p_fields->>'priority','medium'), p_fields->>'campaign_id', p_fields->>'opportunity_id', case when p_proposal is null then 'manual' else 'copilot' end, p_proposal)
    returning task_id into v_id;
  else
    select to_jsonb(t) into v_before from gc.tasks t where task_id = p_task_id and ws = p_ws;
    if v_before is null then raise exception 'task not found'; end if;
    update gc.tasks set title = coalesce(p_fields->>'title', title), description = coalesce(p_fields->>'description', description),
      owner_id = coalesce(p_fields->>'owner_id', owner_id), due_on = coalesce((p_fields->>'due_on')::date, due_on), status = coalesce(p_fields->>'status', status),
      priority = coalesce(p_fields->>'priority', priority), campaign_id = coalesce(p_fields->>'campaign_id', campaign_id),
      opportunity_id = coalesce(p_fields->>'opportunity_id', opportunity_id), deleted = coalesce((p_fields->>'deleted')::boolean, deleted), updated_at = now()
    where task_id = p_task_id and ws = p_ws;
    v_id := p_task_id;
  end if;
  select to_jsonb(t) into v_after from gc.tasks t where task_id = v_id;
  v_audit := gc._audit(p_ws, p_actor, case when p_task_id is null then 'create_task' else 'update_task' end, 'tasks', v_id::text, v_before, v_after, p_proposal);
  return jsonb_build_object('audit_id', v_audit, 'task', v_after);
end $$;

-- Generic undo of any audited change
create or replace function gc.cmd_undo(p_ws text, p_audit_id bigint, p_actor text default 'user') returns jsonb language plpgsql as $$
declare a gc.audit; v_pk text; v_row jsonb;
begin
  perform gc._ws_ok(p_ws);
  select * into a from gc.audit where id = p_audit_id and ws = p_ws;
  if not found then raise exception 'change % not found in this workspace', p_audit_id; end if;
  if exists (select 1 from gc.audit where ws = p_ws and action = 'undo' and (after->>'undone_audit_id')::bigint = p_audit_id) then raise exception 'change % was already undone', p_audit_id; end if;
  v_row := coalesce(a.after, a.before);
  case a.entity
    when 'ws_opportunity_history' then delete from gc.ws_opportunity_history where ws = p_ws and history_id = v_row->>'history_id';
    when 'ws_opportunities' then delete from gc.ws_opportunity_history where ws = p_ws and opportunity_id = v_row->>'opportunity_id';
                                 delete from gc.ws_opportunities where ws = p_ws and opportunity_id = v_row->>'opportunity_id';
    when 'ws_brands' then delete from gc.ws_brands where ws = p_ws and brand_id = v_row->>'brand_id';
    when 'ws_campaigns' then delete from gc.ws_campaigns where ws = p_ws and campaign_id = v_row->>'campaign_id';
    when 'ws_invoice_terms' then delete from gc.ws_invoice_terms where ws = p_ws and opportunity_id = v_row->>'opportunity_id';
    when 'ws_settings' then delete from gc.ws_settings where ws = p_ws and key = v_row->>'key';
    when 'ws_rules' then delete from gc.ws_rules where ws = p_ws and rule_id = v_row->>'rule_id';
    when 'tasks' then delete from gc.tasks where ws = p_ws and task_id = (v_row->>'task_id')::uuid;
    else raise exception 'cannot undo entity %', a.entity;
  end case;
  if a.before is not null then
    execute format('insert into gc.%I select * from jsonb_populate_record(null::gc.%I, $1)', a.entity, a.entity) using a.before;
  end if;
  perform gc._audit(p_ws, p_actor, 'undo', a.entity, a.entity_id, a.after, a.before, a.proposal_id);
  update gc.audit set after = coalesce(after,'{}'::jsonb) || jsonb_build_object('undone_audit_id', p_audit_id) where id = (select max(id) from gc.audit where ws = p_ws and action = 'undo');
  return jsonb_build_object('undone', p_audit_id, 'entity', a.entity, 'entity_id', a.entity_id);
end $$;

create or replace function gc.cmd_reset(p_ws text) returns jsonb language plpgsql as $$
declare n int := 0; c int;
begin
  perform gc._ws_ok(p_ws);
  delete from gc.ws_opportunity_history where ws = p_ws; get diagnostics c = row_count; n := n + c;
  delete from gc.ws_opportunities where ws = p_ws; get diagnostics c = row_count; n := n + c;
  delete from gc.ws_brands where ws = p_ws; get diagnostics c = row_count; n := n + c;
  delete from gc.ws_campaigns where ws = p_ws; get diagnostics c = row_count; n := n + c;
  delete from gc.ws_interactions where ws = p_ws; get diagnostics c = row_count; n := n + c;
  delete from gc.ws_invoice_terms where ws = p_ws; get diagnostics c = row_count; n := n + c;
  delete from gc.ws_settings where ws = p_ws; get diagnostics c = row_count; n := n + c;
  delete from gc.ws_rules where ws = p_ws; get diagnostics c = row_count; n := n + c;
  delete from gc.tasks where ws = p_ws; get diagnostics c = row_count; n := n + c;
  delete from gc.proposals where ws = p_ws; get diagnostics c = row_count; n := n + c;
  delete from gc.audit where ws = p_ws;
  perform gc._audit(p_ws, 'user', 'reset', 'workspace', p_ws, null, jsonb_build_object('rows_removed', n));
  return jsonb_build_object('reset', true, 'rows_removed', n);
end $$;

-- Proposals (copilot never writes directly; a human approves)
create or replace function gc.cmd_propose(p_ws text, p_kind text, p_payload jsonb, p_rationale text, p_evidence jsonb) returns jsonb language plpgsql as $$
declare v gc.proposals;
begin
  perform gc._ws_ok(p_ws);
  insert into gc.proposals (ws, kind, payload, rationale, evidence) values (p_ws, p_kind, p_payload, p_rationale, p_evidence) returning * into v;
  return to_jsonb(v);
end $$;

create or replace function gc.cmd_decide(p_ws text, p_proposal_id uuid, p_decision text, p_payload jsonb default null) returns jsonb language plpgsql as $$
declare p gc.proposals; v_pay jsonb; r jsonb; v_audits bigint[]; a bigint;
begin
  perform gc._ws_ok(p_ws);
  select * into p from gc.proposals where proposal_id = p_proposal_id and ws = p_ws for update;
  if not found then raise exception 'proposal not found'; end if;
  if p_decision = 'reject' then
    if p.status <> 'proposed' then raise exception 'proposal is already %', p.status; end if;
    update gc.proposals set status = 'rejected', decided_at = now() where proposal_id = p_proposal_id;
    return jsonb_build_object('status','rejected');
  elsif p_decision = 'approve' then
    if p.status <> 'proposed' then raise exception 'proposal is already %', p.status; end if;
    v_pay := coalesce(p_payload, p.payload);
    if p.kind = 'create_task' then r := gc.cmd_task_upsert(p_ws, null, v_pay, 'copilot+user', p_proposal_id);
    elsif p.kind = 'update_deal' then r := gc.cmd_edit_deal(p_ws, v_pay->>'opportunity_id', (v_pay->>'effective_date')::date, v_pay->>'stage', (v_pay->>'proposed_value_inr')::bigint, (v_pay->>'confirmed_value_inr')::bigint, v_pay->>'owner_id', v_pay->>'note', 'copilot+user', p_proposal_id);
    elsif p.kind = 'update_campaign' then r := gc.cmd_upsert_campaign(p_ws, v_pay->>'campaign_id', v_pay->'fields', 'copilot+user', p_proposal_id);
    elsif p.kind = 'update_rule' then r := gc.cmd_set_rule(p_ws, v_pay->>'rule_id', (v_pay->>'scale_at')::numeric, (v_pay->>'stop_at')::numeric, (v_pay->>'min_sample')::int, 'copilot+user', p_proposal_id);
    elsif p.kind = 'update_setting' then r := gc.cmd_set_setting(p_ws, v_pay->>'key', v_pay->'value', 'copilot+user', p_proposal_id);
    end if;
    update gc.proposals set status = 'approved', decided_at = now(), payload = v_pay, applied_ref = r where proposal_id = p_proposal_id;
    return jsonb_build_object('status','approved','result', r);
  elsif p_decision = 'undo' then
    if p.status <> 'approved' then raise exception 'only approved proposals can be undone (status is %)', p.status; end if;
    for a in select id from gc.audit where ws = p_ws and proposal_id = p_proposal_id and action <> 'undo' order by id desc loop
      perform gc.cmd_undo(p_ws, a, 'user');
    end loop;
    update gc.proposals set status = 'undone', decided_at = now() where proposal_id = p_proposal_id;
    return jsonb_build_object('status','undone');
  else raise exception 'decision must be approve, reject or undo'; end if;
end $$;
