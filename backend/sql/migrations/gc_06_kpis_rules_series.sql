
create or replace function gc.kpis(p_ws text, p_as_of date) returns jsonb language sql stable as $$
  with f as (select * from gc.facts(p_ws, p_as_of)),
  t as (select * from gc.target_at(p_as_of)),
  e as (select * from gc.event limit 1)
  select jsonb_build_object(
    'as_of', p_as_of,
    'outreach_sent', count(*) filter (where pop='event' and event_type='outreach_sent'),
    'meetings_held', count(*) filter (where pop='event' and event_type='meeting_held'),
    'meetings_booked', count(*) filter (where pop='event' and event_type='meeting_booked'),
    'replies', count(*) filter (where pop='event' and event_type='replied'),
    'interactions', count(*) filter (where pop='event'),
    'brands_touched', count(distinct brand_id) filter (where pop='event'),
    'contacts_touched', count(distinct contact_id) filter (where pop='event'),
    'reply_brands', count(distinct brand_id) filter (where pop='event' and event_type='replied'),
    'positive_reply_brands', count(distinct brand_id) filter (where pop='event' and event_type='replied' and outcome='positive'),
    'opt_outs', count(*) filter (where pop='event' and event_type='opt_out'),
    'team_hours_sim', round(coalesce(sum(hours) filter (where pop='event'),0),1),
    'brands_total', count(*) filter (where pop='brand'),
    'qualified_brands', count(*) filter (where pop='brand' and qual_status='qualified'),
    'engaged_brands', count(*) filter (where pop='brand' and qual_status='engaged'),
    'dormant_brands', count(*) filter (where pop='brand' and qual_status='dormant'),
    'unqualified_brands', count(*) filter (where pop='brand' and qual_status='unqualified'),
    'opportunities', count(*) filter (where pop='opp'),
    'open_opportunities', count(*) filter (where pop='opp' and stage in ('prospecting','contacted','proposal_sent','negotiating')),
    'open_value', coalesce(sum(proposed) filter (where pop='opp' and stage in ('prospecting','contacted','proposal_sent','negotiating')),0),
    'stale_open_opportunities', count(*) filter (where pop='opp' and stage in ('prospecting','contacted','proposal_sent','negotiating') and days_in_stage > 14),
    'confirmed_deals', count(*) filter (where pop='opp' and stage='partner_confirmed'),
    'confirmed_value', coalesce(sum(confirmed) filter (where pop='opp' and stage='partner_confirmed'),0),
    'cash_type_value', coalesce(sum(confirmed) filter (where pop='opp' and stage='partner_confirmed' and support_type='cash'),0),
    'in_kind_value', coalesce(sum(confirmed) filter (where pop='opp' and stage='partner_confirmed' and support_type='in_kind'),0),
    'lost_deals', count(*) filter (where pop='opp' and stage='lost'),
    'lost_value', coalesce(sum(proposed) filter (where pop='opp' and stage='lost'),0),
    'withdrawn_deals', count(*) filter (where pop='opp' and stage='withdrawn'),
    'sim_cash_signed', coalesce(sum(cash_signed) filter (where pop='cash'),0),
    'sim_cash_collected_before_fest', coalesce(sum(cash_paid_before_fest) filter (where pop='cash'),0),
    'sim_cash_unpaid', coalesce(sum(cash_unpaid) filter (where pop='cash'),0),
    'sim_cash_at_risk', coalesce(sum(cash_at_risk) filter (where pop='cash'),0),
    'target_version', (select target_version from t),
    'qualified_brands_goal', (select qualified_brands_goal from t),
    'confirmed_partnerships_goal', (select confirmed_partnerships_goal from t),
    'cash_target_base', (gc.setting(p_ws,'cash_target_base'))::text::numeric,
    'cash_target_stretch', (gc.setting(p_ws,'cash_target_stretch'))::text::numeric,
    'fest_start', gc.setting(p_ws,'fest_start')#>>'{}',
    'days_to_fest', ((gc.setting(p_ws,'fest_start')#>>'{}')::timestamptz at time zone 'Asia/Kolkata')::date - p_as_of,
    'event_name', (select event_name from e),
    'history_start', (select history_start from e), 'history_end', (select history_end from e)
  ) from f $$;

-- Rules engine: per campaign + portfolio
create or replace function gc.evaluate_rules(p_ws text, p_as_of date)
returns table(rule_id text, label text, campaign_id text, campaign_name text, channel_group text, value numeric, sample numeric, min_sample int, scale_at numeric, stop_at numeric, direction text, status text, recommended_action text, provenance text)
language sql stable as $$
  with r as (
    select r.rule_id, r.label, r.metric, r.direction, r.sample_metric, coalesce(w.scale_at, r.scale_at) scale_at, coalesce(w.stop_at, r.stop_at) stop_at,
           coalesce(w.min_sample, r.min_sample) min_sample, r.action_scale, r.action_change, r.action_stop, r.provenance, r.applies_to
    from gc.rules r left join gc.ws_rules w on w.ws = p_ws and w.rule_id = r.rule_id
  ), camp as (select * from gc.u_campaigns(p_ws) where created_at < gc.cutoff(p_as_of) and channel_group <> 'planned'),
  vals as (
    select r.*, c.campaign_id, c.campaign_name, c.channel_group, q.value, q.denominator sample
    from r cross join camp c
    left join lateral (select * from gc.metric_query(p_ws, p_as_of, r.metric, 'campaign', jsonb_build_object('campaign_id', c.campaign_id))) q on true
    where r.applies_to <> 'portfolio'
    union all
    select r.*, null, 'Portfolio', null, q.value, q.denominator
    from r left join lateral (select * from gc.metric_query(p_ws, p_as_of, r.metric, 'none', '{}'::jsonb)) q on true
    where r.applies_to = 'portfolio'
  )
  select v.rule_id, v.label, v.campaign_id, v.campaign_name, v.channel_group, v.value,
    case when v.rule_id = 'R5' then (select count(*) from gc.cash_state(p_ws, p_as_of)) else coalesce(v.sample,0) end,
    v.min_sample, v.scale_at, v.stop_at, v.direction,
    case
      when v.rule_id = 'R1' and coalesce(v.sample,0) = 0 then 'not_applicable'
      when (case when v.rule_id = 'R5' then (select count(*) from gc.cash_state(p_ws, p_as_of)) else coalesce(v.sample,0) end) < v.min_sample then 'insufficient_sample'
      when v.value is null then 'not_applicable'
      when v.direction = 'higher_better' and v.value >= v.scale_at then 'scale'
      when v.direction = 'higher_better' and v.value < v.stop_at then 'stop'
      when v.direction = 'lower_better' and v.value <= v.scale_at then 'scale'
      when v.direction = 'lower_better' and v.value > v.stop_at then 'stop'
      else 'change' end,
    case
      when v.direction = 'higher_better' and v.value >= v.scale_at then v.action_scale
      when v.direction = 'higher_better' and v.value < v.stop_at then v.action_stop
      when v.direction = 'lower_better' and v.value <= v.scale_at then v.action_scale
      when v.direction = 'lower_better' and v.value > v.stop_at then v.action_stop
      else v.action_change end,
    v.provenance
  from vals v order by v.campaign_id nulls last, v.rule_id $$;

-- Weekly series (cumulative snapshots at each week end + flows within the week)
create or replace function gc.weekly_series(p_ws text, p_as_of date) returns jsonb language sql stable as $$
  with weeks as (
    select least(d::date, p_as_of) week_end from generate_series(date '2025-01-19', p_as_of + 6, interval '7 day') d where d::date - 6 <= p_as_of
  ), k as (select w.week_end, gc.kpis(p_ws, w.week_end) k from weeks w)
  select coalesce(jsonb_agg(jsonb_build_object(
    'week_end', week_end,
    'outreach_sent', (k->>'outreach_sent')::int, 'meetings_held', (k->>'meetings_held')::int, 'positive_reply_brands', (k->>'positive_reply_brands')::int,
    'qualified_brands', (k->>'qualified_brands')::int, 'confirmed_deals', (k->>'confirmed_deals')::int, 'confirmed_value', (k->>'confirmed_value')::numeric,
    'cash_type_value', (k->>'cash_type_value')::numeric, 'open_value', (k->>'open_value')::numeric,
    'sim_cash_collected_before_fest', (k->>'sim_cash_collected_before_fest')::numeric,
    'qualified_goal', (k->>'qualified_brands_goal')::int, 'confirmed_goal', (k->>'confirmed_partnerships_goal')::int
  ) order by week_end), '[]'::jsonb) from k $$;

-- Stage outcome history (no leakage) for weighted pipeline and Monte Carlo
create or replace function gc.stage_outcomes(p_ws text, p_as_of date)
returns table(stage text, reached int, resolved int, confirmed int, p_confirm numeric, median_days_to_confirm numeric, days_to_confirm int[])
language sql stable as $$
  with v as (select * from gc.u_opp_history(p_ws) where effective_at < gc.cutoff(p_as_of)),
  latest as (select opportunity_id, stage from gc.opp_state(p_ws, p_as_of)),
  firsts as (select opportunity_id, stage, min(effective_at) first_at from v where stage in ('prospecting','contacted','proposal_sent','negotiating') group by 1,2),
  conf as (select opportunity_id, min(effective_at) conf_at from v where stage='partner_confirmed' group by 1)
  select f.stage, count(*)::int,
    count(*) filter (where l.stage in ('partner_confirmed','lost','withdrawn'))::int,
    count(*) filter (where l.stage = 'partner_confirmed')::int,
    round(count(*) filter (where l.stage = 'partner_confirmed')::numeric / nullif(count(*) filter (where l.stage in ('partner_confirmed','lost','withdrawn')),0), 4),
    percentile_cont(0.5) within group (order by extract(epoch from c.conf_at - f.first_at)/86400) filter (where c.conf_at is not null and l.stage='partner_confirmed'),
    array_agg(round(extract(epoch from c.conf_at - f.first_at)/86400)::int) filter (where c.conf_at is not null and l.stage='partner_confirmed')
  from firsts f join latest l using (opportunity_id) left join conf c using (opportunity_id)
  group by f.stage order by array_position(array['prospecting','contacted','proposal_sent','negotiating'], f.stage) $$;

-- What changed between two dates
create or replace function gc.changes_between(p_ws text, p_from date, p_to date) returns jsonb language sql stable as $$
  with a as (select * from gc.opp_state(p_ws, p_from)), b as (select * from gc.opp_state(p_ws, p_to))
  select jsonb_build_object('from', p_from, 'to', p_to,
    'kpi_from', gc.kpis(p_ws, p_from), 'kpi_to', gc.kpis(p_ws, p_to),
    'stage_changes', coalesce((select jsonb_agg(jsonb_build_object('opportunity_id', b.opportunity_id, 'brand_name', b.brand_name, 'campaign_name', b.campaign_name,
        'from_stage', coalesce(a.stage,'(not yet created)'), 'to_stage', b.stage, 'confirmed_value_from', coalesce(a.confirmed_value_inr,0), 'confirmed_value_to', b.confirmed_value_inr)
        order by b.opportunity_id) from b left join a using (opportunity_id) where a.stage is distinct from b.stage or a.confirmed_value_inr is distinct from b.confirmed_value_inr), '[]'::jsonb)) $$;

-- Pipeline with signing-deadline view (SIMULATED cycle assumptions)
create or replace function gc.pipeline(p_ws text, p_as_of date)
returns table(opportunity_id text, brand_name text, campaign_name text, channel_group text, owner_name text, stage text, support_type text, proposed_value_inr bigint,
              days_in_stage int, stale boolean, p_confirm numeric, weighted_value numeric, expected_cash_date date, cash_before_fest_feasible boolean, is_new boolean)
language sql stable as $$
  with so as (select stage, coalesce(p_confirm, 0.5) p from gc.stage_outcomes(p_ws, p_as_of)),
  med as (select coalesce(percentile_cont(0.5) within group (order by d), 10) md from gc.stage_outcomes(p_ws, p_as_of) s, unnest(s.days_to_confirm) d),
  fest as (select ((gc.setting(p_ws,'fest_start')#>>'{}')::timestamptz at time zone 'Asia/Kolkata')::date fd,
                  gc.setting(p_ws,'sim_terms_mix') tm, gc.setting(p_ws,'sim_advance_mix') am,
                  (gc.setting(p_ws,'sim_onboarding_days')->>'min')::int omin, (gc.setting(p_ws,'sim_onboarding_days')->>'max')::int omax)
  select o.opportunity_id, o.brand_name, o.campaign_name, o.channel_group, o.owner_name, o.stage, o.support_type, o.proposed_value_inr, o.days_in_stage,
    o.days_in_stage > 14, so.p, round(o.proposed_value_inr * coalesce(so.p,0.5)),
    (p_as_of + ceil(med.md)::int + 1 + (fest.omin + gc.h(o.opportunity_id,'onb') % (fest.omax-fest.omin+1))
       + case when gc.pick(fest.am, gc.h(o.opportunity_id,'adv')) > 0 then 0 else gc.pick(fest.tm, gc.h(o.opportunity_id,'terms')) end),
    o.support_type = 'cash' and (p_as_of + ceil(med.md)::int + 1 + (fest.omin + gc.h(o.opportunity_id,'onb') % (fest.omax-fest.omin+1))
       + case when gc.pick(fest.am, gc.h(o.opportunity_id,'adv')) > 0 then 0 else gc.pick(fest.tm, gc.h(o.opportunity_id,'terms')) end) < fest.fd,
    o.is_new
  from gc.opp_state(p_ws, p_as_of) o cross join med cross join fest left join so on so.stage = o.stage
  where o.is_open order by o.proposed_value_inr desc $$;
