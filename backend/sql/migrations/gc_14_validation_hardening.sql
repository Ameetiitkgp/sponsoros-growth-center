create or replace function gc.cmd_set_setting(p_ws text, p_key text, p_value jsonb, p_actor text default 'user', p_proposal uuid default null)
returns jsonb language plpgsql as $function$
declare v_before jsonb; v_after jsonb; v_audit bigint; v_prov text; k text; v jsonb;
begin
  perform gc._ws_ok(p_ws);
  select provenance into v_prov from gc.settings_default where key = p_key;
  if v_prov is null then raise exception 'unknown setting %', p_key; end if;
  if v_prov = 'DATASET' or p_key = 'plan_2027' then raise exception 'setting % comes from the dataset or the model and cannot be edited', p_key; end if;
  if p_key in ('cash_target_base','cash_target_stretch','team_hours_per_week','min_per_email_send','min_per_linkedin_send','min_per_intro','min_per_reply','min_per_meeting','sim_late_share')
     and (jsonb_typeof(p_value) <> 'number' or (p_value)::text::numeric < 0) then raise exception 'setting % needs a non-negative number', p_key; end if;
  if p_key = 'sim_late_share' and (p_value)::text::numeric > 100 then raise exception 'sim_late_share is a percentage (0-100)'; end if;
  if p_key in ('sim_advance_mix','sim_terms_mix') then
    if jsonb_typeof(p_value) <> 'object' then raise exception '% must be an object like {"0":50,"50":50}', p_key; end if;
    for k, v in select * from jsonb_each(p_value) loop
      if k !~ '^\d{1,3}$' or jsonb_typeof(v) <> 'number' or v::text::numeric < 0 then raise exception '% keys must be whole numbers and values non-negative', p_key; end if;
      if p_key = 'sim_advance_mix' and k::int > 100 then raise exception 'advance keys must be 0-100'; end if;
    end loop;
    if (select coalesce(sum(value::text::numeric),0) from jsonb_each(p_value)) <= 0 then raise exception '% weights must add up to more than 0', p_key; end if;
  end if;
  if p_key = 'sim_onboarding_days' and not (jsonb_typeof(p_value->'min') = 'number' and jsonb_typeof(p_value->'max') = 'number'
     and (p_value->>'min')::numeric >= 0 and (p_value->>'max')::numeric >= (p_value->>'min')::numeric and (p_value->>'max')::numeric <= 120) then
    raise exception 'sim_onboarding_days needs {"min":n,"max":m} with 0 <= min <= max <= 120'; end if;
  select to_jsonb(s) into v_before from gc.ws_settings s where ws=p_ws and key=p_key;
  insert into gc.ws_settings as s values (p_ws, p_key, p_value) on conflict (ws, key) do update set value = excluded.value;
  select to_jsonb(s) into v_after from gc.ws_settings s where ws=p_ws and key=p_key;
  v_audit := gc._audit(p_ws, p_actor, 'set_setting', 'ws_settings', p_key, v_before, v_after, p_proposal);
  return jsonb_build_object('audit_id', v_audit, 'key', p_key, 'value', p_value);
end $function$;

create or replace function gc.cmd_task_upsert(p_ws text, p_task_id uuid, p_fields jsonb, p_actor text default 'user', p_proposal uuid default null)
returns jsonb language plpgsql as $function$
declare v_before jsonb; v_after jsonb; v_id uuid; v_audit bigint; v_due date;
begin
  perform gc._ws_ok(p_ws);
  if p_fields ? 'owner_id' and p_fields->>'owner_id' is not null and not exists (select 1 from gc.team where owner_id = p_fields->>'owner_id') then raise exception 'unknown owner %', p_fields->>'owner_id'; end if;
  if p_fields->>'due_on' is not null then
    if p_fields->>'due_on' !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'due_on must be a date (YYYY-MM-DD)'; end if;
    begin v_due := (p_fields->>'due_on')::date; exception when others then raise exception 'due_on must be a valid date'; end;
  end if;
  if p_fields ? 'title' and (length(coalesce(p_fields->>'title','')) < 3 or length(p_fields->>'title') > 200) then raise exception 'title must be 3-200 characters'; end if;
  if p_task_id is null and coalesce(p_fields->>'title','') = '' then raise exception 'title is required'; end if;
  if p_fields->>'status' is not null and p_fields->>'status' not in ('todo','in_progress','done') then raise exception 'status must be todo, in_progress or done'; end if;
  if p_fields->>'priority' is not null and p_fields->>'priority' not in ('low','medium','high') then raise exception 'priority must be low, medium or high'; end if;
  if length(coalesce(p_fields->>'description','')) > 1000 then raise exception 'description too long (max 1000)'; end if;
  if p_task_id is null then
    insert into gc.tasks (ws, title, description, owner_id, due_on, status, priority, campaign_id, opportunity_id, source, proposal_id)
    values (p_ws, p_fields->>'title', p_fields->>'description', p_fields->>'owner_id', v_due, coalesce(p_fields->>'status','todo'),
            coalesce(p_fields->>'priority','medium'), p_fields->>'campaign_id', p_fields->>'opportunity_id', case when p_proposal is null then 'manual' else 'copilot' end, p_proposal)
    returning task_id into v_id;
  else
    select to_jsonb(t) into v_before from gc.tasks t where task_id = p_task_id and ws = p_ws;
    if v_before is null then raise exception 'task not found'; end if;
    update gc.tasks set title = coalesce(p_fields->>'title', title), description = coalesce(p_fields->>'description', description),
      owner_id = coalesce(p_fields->>'owner_id', owner_id), due_on = coalesce(v_due, due_on), status = coalesce(p_fields->>'status', status),
      priority = coalesce(p_fields->>'priority', priority), campaign_id = coalesce(p_fields->>'campaign_id', campaign_id),
      opportunity_id = coalesce(p_fields->>'opportunity_id', opportunity_id), deleted = coalesce((p_fields->>'deleted')::boolean, deleted), updated_at = now()
    where task_id = p_task_id and ws = p_ws;
    v_id := p_task_id;
  end if;
  select to_jsonb(t) into v_after from gc.tasks t where task_id = v_id;
  v_audit := gc._audit(p_ws, p_actor, case when p_task_id is null then 'create_task' else 'update_task' end, 'tasks', v_id::text, v_before, v_after, p_proposal);
  return jsonb_build_object('audit_id', v_audit, 'task', v_after);
end $function$;

delete from gc.ws_settings where ws = 'fuzz-test-0001' and key = 'fest_start';
