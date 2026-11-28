
create or replace function gc.cutoff(p_as_of date) returns timestamptz language sql immutable as
$$ select ((p_as_of + 1)::timestamp at time zone 'Asia/Kolkata') $$;
comment on function gc.cutoff is 'Exclusive cutoff: end of p_as_of in Asia/Kolkata. Records with ts < cutoff are visible.';

create or replace function gc.setting(p_ws text, p_key text) returns jsonb language sql stable as
$$ select coalesce((select value from gc.ws_settings where ws = p_ws and key = p_key), (select value from gc.settings_default where key = p_key)) $$;

create or replace function gc.h(p_id text, p_salt text) returns int language sql immutable as
$$ select abs(('x' || substr(md5(p_id || ':' || p_salt), 1, 8))::bit(32)::int) % 100 $$;

create or replace function gc.pick(p_mix jsonb, p_h int) returns int language plpgsql immutable as $$
declare k text; acc int := 0; last int := 0;
begin
  for k in select key from jsonb_each(p_mix) order by key::int loop
    acc := acc + (p_mix->>k)::int; last := k::int;
    if p_h < acc then return k::int; end if;
  end loop;
  return last;
end $$;

-- ===== unions of base + workspace overlays =====
create or replace function gc.u_brands(p_ws text) returns table(brand_id text, brand_name text, industry text, owner_id text, created_at timestamptz, is_new boolean)
language sql stable as $$
  select brand_id, brand_name, industry, owner_id, created_at, false from gc.brands
  union all select brand_id, brand_name, industry, owner_id, created_at, true from gc.ws_brands where ws = p_ws $$;

create or replace function gc.u_opportunities(p_ws text) returns table(opportunity_id text, opportunity_name text, brand_id text, campaign_id text, support_type text, created_at timestamptz, is_new boolean)
language sql stable as $$
  select opportunity_id, opportunity_name, brand_id, campaign_id, support_type, created_at, false from gc.opportunities
  union all select opportunity_id, opportunity_name, brand_id, campaign_id, support_type, created_at, true from gc.ws_opportunities where ws = p_ws $$;

create or replace function gc.u_campaigns(p_ws text) returns table(campaign_id text, campaign_name text, channel text, channel_group text, objective text, owner_id text, status text, weekly_hours numeric, planned_start_at timestamptz, planned_end_at timestamptz, created_at timestamptz, is_new boolean)
language sql stable as $$
  select c.campaign_id, coalesce(w.campaign_name, c.campaign_name), coalesce(w.channel, c.channel), coalesce(w.channel_group, c.channel_group),
         coalesce(w.objective, c.objective), coalesce(w.owner_id, c.owner_id), coalesce(w.status, 'active'), w.weekly_hours,
         coalesce(w.planned_start_at, c.planned_start_at), coalesce(w.planned_end_at, c.planned_end_at), c.created_at, false
  from gc.campaigns c left join gc.ws_campaigns w on w.ws = p_ws and w.campaign_id = c.campaign_id
  union all
  select w.campaign_id, w.campaign_name, w.channel, w.channel_group, w.objective, w.owner_id, w.status, w.weekly_hours, w.planned_start_at, w.planned_end_at, w.created_at, true
  from gc.ws_campaigns w where w.ws = p_ws and not exists (select 1 from gc.campaigns c where c.campaign_id = w.campaign_id) $$;

create or replace function gc.u_opp_history(p_ws text) returns table(history_id text, opportunity_id text, stage text, proposed_value_inr bigint, confirmed_value_inr bigint, owner_id text, effective_at timestamptz, src_rank int, created_at timestamptz)
language sql stable as $$
  select history_id, opportunity_id, stage, proposed_value_inr, confirmed_value_inr, owner_id, effective_at, 0, '-infinity'::timestamptz from gc.opportunity_history
  union all select history_id, opportunity_id, stage, proposed_value_inr, confirmed_value_inr, owner_id, effective_at, 1, created_at from gc.ws_opportunity_history where ws = p_ws $$;

create or replace function gc.u_interactions(p_ws text) returns table(interaction_id text, brand_id text, contact_id text, campaign_id text, owner_id text, channel text, event_type text, outcome text, occurred_at timestamptz, is_new boolean)
language sql stable as $$
  select interaction_id, brand_id, contact_id, campaign_id, owner_id, channel, event_type, outcome, occurred_at, false from gc.interactions
  union all select interaction_id, brand_id, contact_id, campaign_id, owner_id, channel, event_type, outcome, occurred_at, true from gc.ws_interactions where ws = p_ws $$;

-- ===== as-of snapshots =====
create or replace function gc.opp_state(p_ws text, p_as_of date)
returns table(opportunity_id text, opportunity_name text, brand_id text, brand_name text, industry text, campaign_id text, campaign_name text, channel text, channel_group text,
              support_type text, created_at timestamptz, stage text, proposed_value_inr bigint, confirmed_value_inr bigint, owner_id text, owner_name text,
              stage_since timestamptz, days_in_stage int, ever_confirmed boolean, is_open boolean, is_new boolean, history_id text, versions int)
language sql stable as $$
  with v as (
    select h.*, row_number() over (partition by h.opportunity_id order by h.effective_at desc, h.src_rank desc, h.created_at desc, h.history_id desc) rn
    from gc.u_opp_history(p_ws) h where h.effective_at < gc.cutoff(p_as_of)
  ), latest as (select * from v where rn = 1),
  agg as (
    select l.opportunity_id,
           max(v.effective_at) filter (where v.stage <> l.stage) last_diff,
           bool_or(v.stage = 'partner_confirmed') ever_conf, count(*)::int nver
    from latest l join v on v.opportunity_id = l.opportunity_id group by l.opportunity_id
  ), since as (
    select l.opportunity_id, min(v.effective_at) since
    from latest l join v on v.opportunity_id = l.opportunity_id join agg a on a.opportunity_id = l.opportunity_id
    where v.stage = l.stage and (a.last_diff is null or v.effective_at > a.last_diff) group by l.opportunity_id
  )
  select o.opportunity_id, o.opportunity_name, o.brand_id, b.brand_name, b.industry, o.campaign_id, c.campaign_name, c.channel, c.channel_group,
         o.support_type, o.created_at, l.stage, l.proposed_value_inr,
         case when l.stage = 'partner_confirmed' then l.confirmed_value_inr else 0 end,
         l.owner_id, t.owner_name, s.since,
         greatest(0, (gc.cutoff(p_as_of)::date - (s.since at time zone 'Asia/Kolkata')::date) - 1)::int,
         a.ever_conf, l.stage in ('prospecting','contacted','proposal_sent','negotiating'), o.is_new, l.history_id, a.nver
  from latest l
  join gc.u_opportunities(p_ws) o on o.opportunity_id = l.opportunity_id and o.created_at < gc.cutoff(p_as_of)
  join agg a on a.opportunity_id = l.opportunity_id
  join since s on s.opportunity_id = l.opportunity_id
  left join gc.u_brands(p_ws) b on b.brand_id = o.brand_id
  left join gc.u_campaigns(p_ws) c on c.campaign_id = o.campaign_id
  left join gc.team t on t.owner_id = l.owner_id $$;

create or replace function gc.brand_state(p_ws text, p_as_of date)
returns table(brand_id text, brand_name text, industry text, owner_id text, owner_name text, qualification_status text, reason text, source_campaign_id text, status_since timestamptz, created_at timestamptz, is_new boolean)
language sql stable as $$
  with q as (
    select distinct on (brand_id) brand_id, qualification_status, reason, campaign_id, effective_at
    from gc.qualification_history where effective_at < gc.cutoff(p_as_of)
    order by brand_id, effective_at desc, history_id desc
  )
  select b.brand_id, b.brand_name, b.industry, b.owner_id, t.owner_name, coalesce(q.qualification_status, 'not_assessed'), q.reason, q.campaign_id, q.effective_at, b.created_at, b.is_new
  from gc.u_brands(p_ws) b left join q on q.brand_id = b.brand_id left join gc.team t on t.owner_id = b.owner_id
  where b.created_at < gc.cutoff(p_as_of) $$;

create or replace function gc.target_at(p_as_of date) returns gc.targets language sql stable as
$$ select * from gc.targets where effective_at < gc.cutoff(p_as_of) order by effective_at desc limit 1 $$;
