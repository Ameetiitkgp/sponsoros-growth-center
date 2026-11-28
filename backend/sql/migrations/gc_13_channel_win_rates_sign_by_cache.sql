-- Channel-aware win probabilities: every resolved deal passed through every stage, so stage-level
-- rates were identical (81%). Channel is the real separator (cold 1/5 vs warm 12/12 on 15 Mar).
create or replace function gc.win_rates(p_ws text, p_as_of date)
returns table(channel_group text, won int, lost int, open int, p_win numeric)
language sql stable as $$
  with o as (select coalesce(o.channel_group,'unknown') cg, o.stage, o.is_open from gc.opp_state(p_ws, p_as_of) o),
  g as (
    select cg, count(*) filter (where stage='partner_confirmed')::int won,
           count(*) filter (where stage in ('lost','withdrawn'))::int lost,
           count(*) filter (where is_open)::int open from o group by cg
    union all
    select 'all', count(*) filter (where stage='partner_confirmed')::int,
           count(*) filter (where stage in ('lost','withdrawn'))::int,
           count(*) filter (where is_open)::int from o)
  -- Beta(1,1) prior per channel (Laplace): small samples are pulled toward 50%, never 0% or 100%
  select cg, won, lost, open, round((won + 1)::numeric / (won + lost + 2), 4) from g
$$;

drop function if exists gc.pipeline(text, date);
create function gc.pipeline(p_ws text, p_as_of date)
 returns table(opportunity_id text, brand_name text, campaign_name text, channel_group text, owner_name text, stage text, support_type text,
   proposed_value_inr bigint, days_in_stage integer, stale boolean, p_confirm numeric, weighted_value numeric, expected_cash_date date,
   cash_before_fest_feasible boolean, is_new boolean, sign_by date, days_left_to_sign integer, cycle_days integer)
 language sql stable as $function$
  with wr as (select w.channel_group cg, w.p_win from gc.win_rates(p_ws, p_as_of) w),
  wall as (select p_win from wr where cg = 'all'),
  med as (select coalesce(percentile_cont(0.5) within group (order by d), 10) md from gc.stage_outcomes(p_ws, p_as_of) s, unnest(s.days_to_confirm) d),
  fest as (select ((gc.setting(p_ws,'fest_start')#>>'{}')::timestamptz at time zone 'Asia/Kolkata')::date fd,
                  gc.setting(p_ws,'sim_terms_mix') tm, gc.setting(p_ws,'sim_advance_mix') am,
                  (gc.setting(p_ws,'sim_onboarding_days')->>'min')::int omin, (gc.setting(p_ws,'sim_onboarding_days')->>'max')::int omax),
  x as (
    select o.*, med.md, fest.fd,
      1 + (fest.omin + gc.h(o.opportunity_id,'onb') % (fest.omax-fest.omin+1))
        + case when gc.pick(fest.am, gc.h(o.opportunity_id,'adv')) > 0 then 0 else gc.pick(fest.tm, gc.h(o.opportunity_id,'terms')) end as pay_lag,
      coalesce((select p_win from wr where wr.cg = o.channel_group), (select p_win from wall), 0.5) * case when o.days_in_stage > 14 then 0.6 else 1 end as p
    from gc.opp_state(p_ws, p_as_of) o cross join med cross join fest
    where o.is_open)
  select opportunity_id, brand_name, campaign_name, channel_group, owner_name, stage, support_type, proposed_value_inr, days_in_stage,
    days_in_stage > 14, round(p, 4), round(proposed_value_inr * p),
    p_as_of + ceil(md)::int + pay_lag,
    support_type = 'cash' and (p_as_of + ceil(md)::int + pay_lag) < fd,
    is_new,
    case when support_type = 'cash' then fd - pay_lag - 1 end,
    case when support_type = 'cash' then (fd - pay_lag - 1) - p_as_of end,
    pay_lag
  from x order by proposed_value_inr desc
$function$;

create table if not exists gc.copilot_cache (key text primary key, ws text not null, response jsonb not null, created_at timestamptz not null default now());
create table if not exists gc.copilot_usage (day date primary key, n int not null default 0);
alter table gc.copilot_cache enable row level security;
alter table gc.copilot_usage enable row level security;
insert into gc.copilot_config(key, value) values ('daily_cap', '1500'), ('cache_ttl_hours', '24') on conflict (key) do nothing;

create or replace function gc.copilot_bump() returns int language sql as $$
  insert into gc.copilot_usage(day, n) values ((now() at time zone 'Asia/Kolkata')::date, 1)
  on conflict (day) do update set n = gc.copilot_usage.n + 1 returning n $$;

create or replace function gc.ws_version(p_ws text) returns text language sql stable as $$
  select coalesce((select max(id)::text from gc.audit where ws = p_ws), '0') $$;
