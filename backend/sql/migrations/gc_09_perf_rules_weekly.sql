
create or replace function gc.evaluate_rules(p_ws text, p_as_of date)
returns table(rule_id text, label text, campaign_id text, campaign_name text, channel_group text, value numeric, sample numeric, min_sample int, scale_at numeric, stop_at numeric, direction text, status text, recommended_action text, provenance text)
language sql stable as $$
  with r as (
    select r.rule_id, r.label, r.metric, r.direction, coalesce(w.scale_at, r.scale_at) scale_at, coalesce(w.stop_at, r.stop_at) stop_at,
           coalesce(w.min_sample, r.min_sample) min_sample, r.action_scale, r.action_change, r.action_stop, r.provenance, r.applies_to
    from gc.rules r left join gc.ws_rules w on w.ws = p_ws and w.rule_id = r.rule_id
  ), ct as (select jsonb_array_elements(gc.campaign_table(p_ws, p_as_of)) c),
  camp as (
    select c->>'campaign_id' campaign_id, c->>'campaign_name' campaign_name, c->>'channel_group' channel_group, c->>'status' status,
      coalesce((c->>'outreach_sent')::numeric,0) sends, coalesce((c->>'meetings_held')::numeric,0) meetings, coalesce((c->>'confirmed_deals')::numeric,0) deals,
      coalesce((c->>'brands_touched')::numeric,0) touched, coalesce((c->>'positive_reply_brands')::numeric,0) pos,
      coalesce((c->>'confirmed_value')::numeric,0) val, coalesce((c->>'team_hours_sim')::numeric,0) hrs
    from ct where (c->>'created_at')::timestamptz < gc.cutoff(p_as_of) and c->>'channel_group' <> 'planned'
  ), k as (select gc.kpis(p_ws, p_as_of) k),
  vals as (
    select r.*, c.campaign_id, c.campaign_name, c.channel_group,
      case r.metric when 'meetings_per_100_sends' then round(100*c.meetings/nullif(c.sends,0),4)
                    when 'deals_per_10_meetings' then round(10*c.deals/nullif(c.meetings,0),4)
                    when 'positive_reply_rate' then round(c.pos/nullif(c.touched,0),4)
                    when 'value_per_team_hour' then round(c.val/nullif(c.hrs,0),2) end v,
      case r.metric when 'meetings_per_100_sends' then c.sends when 'deals_per_10_meetings' then c.meetings
                    when 'positive_reply_rate' then c.touched when 'value_per_team_hour' then c.hrs end s
    from r cross join camp c where r.applies_to <> 'portfolio'
    union all
    select r.*, null, 'Portfolio', null,
      round((k->>'sim_cash_at_risk')::numeric / nullif((k->>'sim_cash_signed')::numeric,0),4),
      (select count(*) from gc.cash_state(p_ws, p_as_of))
    from r cross join k where r.applies_to = 'portfolio'
  )
  select v.rule_id, v.label, v.campaign_id, v.campaign_name, v.channel_group, v.v, coalesce(v.s,0), v.min_sample, v.scale_at, v.stop_at, v.direction,
    case
      when v.rule_id = 'R1' and coalesce(v.s,0) = 0 then 'not_applicable'
      when coalesce(v.s,0) < v.min_sample then 'insufficient_sample'
      when v.v is null then 'not_applicable'
      when v.direction = 'higher_better' and v.v >= v.scale_at then 'scale'
      when v.direction = 'higher_better' and v.v < v.stop_at then 'stop'
      when v.direction = 'lower_better' and v.v <= v.scale_at then 'scale'
      when v.direction = 'lower_better' and v.v > v.stop_at then 'stop'
      else 'change' end,
    case
      when coalesce(v.s,0) < v.min_sample or v.v is null then 'Collect more data before deciding'
      when v.direction = 'higher_better' and v.v >= v.scale_at then v.action_scale
      when v.direction = 'higher_better' and v.v < v.stop_at then v.action_stop
      when v.direction = 'lower_better' and v.v <= v.scale_at then v.action_scale
      when v.direction = 'lower_better' and v.v > v.stop_at then v.action_stop
      else v.action_change end,
    v.provenance
  from vals v order by v.campaign_id nulls last, v.rule_id $$;

create or replace function gc.weekly_series(p_ws text, p_as_of date) returns jsonb language sql stable as $$
  with weeks as (
    select least(d::date, p_as_of) week_end from generate_series(date '2025-01-19', p_as_of + 6, interval '7 day') d where d::date - 6 <= p_as_of
  ),
  ev as (select occurred_at, event_type, outcome, brand_id from gc.u_interactions(p_ws) where occurred_at < gc.cutoff(p_as_of)),
  w as (
    select w.week_end,
      (select count(*) from ev where occurred_at < gc.cutoff(w.week_end) and event_type='outreach_sent') outreach_sent,
      (select count(*) from ev where occurred_at < gc.cutoff(w.week_end) and event_type='meeting_held') meetings_held,
      (select count(distinct brand_id) from ev where occurred_at < gc.cutoff(w.week_end) and event_type='replied' and outcome='positive') positive_reply_brands,
      (select count(*) from gc.brand_state(p_ws, w.week_end) where qualification_status='qualified') qualified_brands,
      o.confirmed_deals, o.confirmed_value, o.cash_type_value, o.open_value,
      (select coalesce(sum(paid_before_fest_inr),0) from gc.cash_state(p_ws, w.week_end)) sim_cash_collected_before_fest,
      t.qualified_brands_goal, t.confirmed_partnerships_goal
    from weeks w
    cross join lateral (select count(*) filter (where stage='partner_confirmed') confirmed_deals, coalesce(sum(confirmed_value_inr),0) confirmed_value,
                         coalesce(sum(confirmed_value_inr) filter (where support_type='cash'),0) cash_type_value,
                         coalesce(sum(proposed_value_inr) filter (where is_open),0) open_value from gc.opp_state(p_ws, w.week_end)) o
    cross join lateral (select * from gc.target_at(w.week_end)) t
  )
  select coalesce(jsonb_agg(jsonb_build_object('week_end', week_end, 'outreach_sent', outreach_sent, 'meetings_held', meetings_held, 'positive_reply_brands', positive_reply_brands,
    'qualified_brands', qualified_brands, 'confirmed_deals', confirmed_deals, 'confirmed_value', confirmed_value, 'cash_type_value', cash_type_value, 'open_value', open_value,
    'sim_cash_collected_before_fest', sim_cash_collected_before_fest, 'qualified_goal', qualified_brands_goal, 'confirmed_goal', confirmed_partnerships_goal) order by week_end), '[]'::jsonb)
  from w $$;
