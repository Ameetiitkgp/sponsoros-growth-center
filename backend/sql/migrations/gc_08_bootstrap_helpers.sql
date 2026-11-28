
create or replace function gc.campaign_table(p_ws text, p_as_of date) returns jsonb language sql stable as $$
  with f as (select * from gc.facts(p_ws, p_as_of)),
  c as (select * from gc.u_campaigns(p_ws)),
  a as (
    select campaign_id,
      count(distinct brand_id) filter (where pop='event') brands_touched,
      count(*) filter (where pop='event' and event_type='outreach_sent') outreach_sent,
      count(distinct brand_id) filter (where pop='event' and event_type='replied') reply_brands,
      count(distinct brand_id) filter (where pop='event' and event_type='replied' and outcome='positive') positive_reply_brands,
      count(*) filter (where pop='event' and event_type='meeting_held') meetings_held,
      count(*) filter (where pop='brand' and qual_status='qualified') qualified_brands,
      count(*) filter (where pop='opp') opportunities,
      count(*) filter (where pop='opp' and stage in ('prospecting','contacted','proposal_sent','negotiating')) open_opportunities,
      coalesce(sum(proposed) filter (where pop='opp' and stage in ('prospecting','contacted','proposal_sent','negotiating')),0) open_value,
      count(*) filter (where pop='opp' and stage='partner_confirmed') confirmed_deals,
      coalesce(sum(confirmed) filter (where pop='opp' and stage='partner_confirmed'),0) confirmed_value,
      coalesce(sum(confirmed) filter (where pop='opp' and stage='partner_confirmed' and support_type='cash'),0) cash_type_value,
      coalesce(sum(cash_paid_before_fest) filter (where pop='cash'),0) sim_cash_before_fest,
      round(coalesce(sum(hours) filter (where pop='event'),0),1) team_hours_sim
    from f group by campaign_id
  )
  select coalesce(jsonb_agg(to_jsonb(c) || coalesce(to_jsonb(a) - 'campaign_id', '{}'::jsonb) order by c.campaign_id), '[]'::jsonb)
  from c left join a using (campaign_id) $$;

create or replace function gc.bootstrap(p_ws text, p_as_of date) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'as_of', p_as_of,
    'kpis', gc.kpis(p_ws, p_as_of),
    'weekly', gc.weekly_series(p_ws, p_as_of),
    'campaigns', gc.campaign_table(p_ws, p_as_of),
    'rules', (select coalesce(jsonb_agg(to_jsonb(r)), '[]') from gc.evaluate_rules(p_ws, p_as_of) r),
    'pipeline', (select coalesce(jsonb_agg(to_jsonb(p)), '[]') from gc.pipeline(p_ws, p_as_of) p),
    'opportunities', (select coalesce(jsonb_agg(to_jsonb(o) - 'versions' order by o.opportunity_id), '[]') from gc.opp_state(p_ws, p_as_of) o),
    'cash', (select coalesce(jsonb_agg(to_jsonb(c) order by c.expected_final_at), '[]') from gc.cash_state(p_ws, p_as_of) c),
    'stage_outcomes', (select coalesce(jsonb_agg(to_jsonb(s) - 'days_to_confirm'), '[]') from gc.stage_outcomes(p_ws, p_as_of) s),
    'tasks', (select coalesce(jsonb_agg(to_jsonb(t) order by t.status, t.due_on nulls last, t.created_at), '[]') from gc.tasks t where t.ws = p_ws and not t.deleted),
    'proposals', (select coalesce(jsonb_agg(to_jsonb(p) order by p.created_at desc), '[]') from (select * from gc.proposals where ws = p_ws order by created_at desc limit 30) p),
    'audit', (select coalesce(jsonb_agg(to_jsonb(a) order by a.id desc), '[]') from (select id, actor, action, entity, entity_id, before, after, proposal_id, at,
               exists (select 1 from gc.audit u where u.ws = p_ws and u.action = 'undo' and (u.after->>'undone_audit_id')::bigint = x.id) undone
               from gc.audit x where ws = p_ws order by id desc limit 40) a),
    'settings', (select jsonb_agg(jsonb_build_object('key', d.key, 'value', coalesce(w.value, d.value), 'default', d.value, 'label', d.label, 'unit', d.unit, 'provenance', d.provenance, 'note', d.note, 'overridden', w.key is not null) order by d.key)
                 from gc.settings_default d left join gc.ws_settings w on w.ws = p_ws and w.key = d.key),
    'team', (select jsonb_agg(to_jsonb(t) order by owner_id) from gc.team t),
    'brands', (select jsonb_agg(jsonb_build_object('brand_id', brand_id, 'brand_name', brand_name, 'industry', industry) order by brand_name) from gc.u_brands(p_ws)),
    'metric_catalog', (select jsonb_agg(to_jsonb(m)) from gc.metric_catalog() m)
  ) $$;
