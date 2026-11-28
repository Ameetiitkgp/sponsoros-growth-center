
create or replace function gc.cash_state(p_ws text, p_as_of date)
returns table(opportunity_id text, brand_id text, brand_name text, owner_id text, owner_name text, campaign_id text, campaign_name text, channel_group text, industry text,
              amount_inr bigint, confirmed_at timestamptz, advance_pct int, terms_days int, onboarding_days int, late_days int, terms_overridden boolean,
              invoice_at timestamptz, ready_at timestamptz, advance_inr bigint, advance_paid_at timestamptz, balance_inr bigint, balance_paid_at timestamptz,
              paid_to_date_inr bigint, paid_before_fest_inr bigint, unpaid_inr bigint, at_risk_inr bigint, expected_final_at timestamptz)
language sql stable as $$
  with p as (
    select gc.setting(p_ws,'sim_advance_mix') adv_mix, gc.setting(p_ws,'sim_terms_mix') terms_mix,
           (gc.setting(p_ws,'sim_onboarding_days')->>'min')::int omin, (gc.setting(p_ws,'sim_onboarding_days')->>'max')::int omax,
           (gc.setting(p_ws,'sim_late_share'))::text::int late_share,
           (gc.setting(p_ws,'fest_start')#>>'{}')::timestamptz fest, gc.cutoff(p_as_of) cut
  ), d as (
    select o.*, p.*,
      coalesce(w.advance_pct, gc.pick(p.adv_mix, gc.h(o.opportunity_id,'adv'))) adv,
      coalesce(w.terms_days, gc.pick(p.terms_mix, gc.h(o.opportunity_id,'terms'))) terms,
      coalesce(w.onboarding_days, p.omin + gc.h(o.opportunity_id,'onb') % (p.omax - p.omin + 1)) onb,
      case when gc.h(o.opportunity_id,'late') < p.late_share then 1 + gc.h(o.opportunity_id,'lated') % 10 else 0 end late,
      w.opportunity_id is not null overridden
    from gc.opp_state(p_ws, p_as_of) o cross join p
    left join gc.ws_invoice_terms w on w.ws = p_ws and w.opportunity_id = o.opportunity_id
    where o.stage = 'partner_confirmed' and o.support_type = 'cash' and o.confirmed_value_inr > 0
  ), e as (
    select d.*, d.stage_since + interval '1 day' inv, d.stage_since + interval '1 day' + make_interval(days => d.onb) rdy,
      (d.confirmed_value_inr * d.adv / 100)::bigint adv_amt from d
  ), f as (
    select e.*, case when e.adv > 0 then e.rdy + make_interval(days => e.late) end adv_at,
      e.confirmed_value_inr - e.adv_amt bal_amt, e.rdy + make_interval(days => e.terms + e.late) bal_at from e
  )
  select f.opportunity_id, f.brand_id, f.brand_name, f.owner_id, f.owner_name, f.campaign_id, f.campaign_name, f.channel_group, f.industry,
    f.confirmed_value_inr, f.stage_since, f.adv, f.terms, f.onb, f.late, f.overridden, f.inv, f.rdy, f.adv_amt, f.adv_at, f.bal_amt, f.bal_at,
    (case when f.adv_at < f.cut then f.adv_amt else 0 end + case when f.bal_at < f.cut then f.bal_amt else 0 end)::bigint,
    (case when f.adv_at < least(f.cut, f.fest) then f.adv_amt else 0 end + case when f.bal_at < least(f.cut, f.fest) then f.bal_amt else 0 end)::bigint,
    (f.confirmed_value_inr - case when f.adv_at < f.cut then f.adv_amt else 0 end - case when f.bal_at < f.cut then f.bal_amt else 0 end)::bigint,
    (case when f.adv_amt > 0 and f.adv_at >= f.fest then f.adv_amt else 0 end + case when f.bal_at >= f.fest then f.bal_amt else 0 end)::bigint,
    f.bal_at
  from f $$;

create type gc.fact as (pop text, rec_id text, brand_id text, brand_name text, contact_id text, job_title text, campaign_id text, campaign_name text, channel text, channel_group text,
  owner_id text, owner_name text, industry text, stage text, support_type text, qual_status text, event_type text, outcome text, ts timestamptz,
  proposed numeric, confirmed numeric, hours numeric, cash_signed numeric, cash_paid_before_fest numeric, cash_unpaid numeric, cash_at_risk numeric, days_in_stage int);

create or replace function gc.facts(p_ws text, p_as_of date) returns setof gc.fact language sql stable as $$
  with s as (
    select (gc.setting(p_ws,'min_per_email_send'))::text::numeric em, (gc.setting(p_ws,'min_per_linkedin_send'))::text::numeric li,
           (gc.setting(p_ws,'min_per_intro'))::text::numeric intro, (gc.setting(p_ws,'min_per_reply'))::text::numeric rep,
           (gc.setting(p_ws,'min_per_meeting'))::text::numeric mtg
  )
  select 'event'::text, i.interaction_id, i.brand_id, b.brand_name, i.contact_id, ct.job_title, i.campaign_id, c.campaign_name, coalesce(i.channel, c.channel), c.channel_group,
         i.owner_id, t.owner_name, b.industry, null::text, null::text, null::text, i.event_type, i.outcome, i.occurred_at, null::numeric, null::numeric,
         round((case when i.event_type = 'outreach_sent' and coalesce(i.channel,c.channel) = 'linkedin' then s.li
                     when i.event_type = 'outreach_sent' then s.em
                     when i.event_type in ('introduction_received','web_inbound') then s.intro
                     when i.event_type = 'replied' then s.rep
                     when i.event_type = 'meeting_held' then s.mtg else 0 end) / 60.0, 3),
         null::numeric, null::numeric, null::numeric, null::numeric, null::int
  from gc.u_interactions(p_ws) i cross join s
  left join gc.u_brands(p_ws) b on b.brand_id = i.brand_id
  left join gc.contacts ct on ct.contact_id = i.contact_id
  left join gc.u_campaigns(p_ws) c on c.campaign_id = i.campaign_id
  left join gc.team t on t.owner_id = i.owner_id
  where i.occurred_at < gc.cutoff(p_as_of)
  union all
  select 'brand', bs.brand_id, bs.brand_id, bs.brand_name, null, null, bs.source_campaign_id, c.campaign_name, c.channel, c.channel_group, bs.owner_id, bs.owner_name, bs.industry,
         null, null, bs.qualification_status, null, null, bs.status_since, null, null, null, null, null, null, null, null
  from gc.brand_state(p_ws, p_as_of) bs left join gc.u_campaigns(p_ws) c on c.campaign_id = bs.source_campaign_id
  union all
  select 'opp', o.opportunity_id, o.brand_id, o.brand_name, null, null, o.campaign_id, o.campaign_name, o.channel, o.channel_group, o.owner_id, o.owner_name, o.industry,
         o.stage, o.support_type, null, null, null, o.created_at, o.proposed_value_inr, o.confirmed_value_inr, null, null, null, null, null, o.days_in_stage
  from gc.opp_state(p_ws, p_as_of) o
  union all
  select 'cash', x.opportunity_id, x.brand_id, x.brand_name, null, null, x.campaign_id, x.campaign_name, null, x.channel_group, x.owner_id, x.owner_name, x.industry,
         'partner_confirmed', 'cash', null, null, null, x.confirmed_at, null, null, null, x.amount_inr, x.paid_before_fest_inr, x.unpaid_inr, x.at_risk_inr, null
  from gc.cash_state(p_ws, p_as_of) x $$;

create or replace function gc.metric_catalog() returns table(metric text, population text, agg text, unit text, provenance text, definition text)
language sql immutable as $$ values
 ('outreach_sent','event','count','events','DATASET','Count of outreach_sent events (attempts, not brands)'),
 ('replies','event','count','events','DATASET','Count of replied events (any classification)'),
 ('meetings_booked','event','count','events','DATASET','Count of meeting_booked events'),
 ('meetings_held','event','count','events','DATASET','Count of meeting_held events'),
 ('opt_outs','event','count','events','DATASET','Count of opt_out (do_not_contact) events'),
 ('introductions','event','count','events','DATASET','Count of introduction_received events'),
 ('inbound_forms','event','count','events','DATASET','Count of web_inbound events'),
 ('interactions','event','count','events','DATASET','Count of deduplicated interaction events'),
 ('brands_touched','event','brands','brands','DATASET','Distinct brands with any interaction'),
 ('contacts_touched','event','contacts','contacts','DATASET','Distinct contacts with any interaction'),
 ('reply_brands','event','brands','brands','DATASET','Distinct brands with a replied event'),
 ('positive_reply_brands','event','brands','brands','DATASET','Distinct brands with replied + outcome positive'),
 ('meeting_brands','event','brands','brands','DATASET','Distinct brands with a meeting_held event'),
 ('team_hours','event','sum_hours','hours','SIMULATED','Team hours implied by interactions x minutes-per-activity settings'),
 ('brands_total','brand','brands','brands','DATASET','Brands in research list (created by the date)'),
 ('qualified_brands','brand','brands','brands','DATASET','Brands whose latest qualification is qualified'),
 ('engaged_brands','brand','brands','brands','DATASET','Brands whose latest qualification is engaged'),
 ('dormant_brands','brand','brands','brands','DATASET','Brands whose latest qualification is dormant'),
 ('unqualified_brands','brand','brands','brands','DATASET','Brands whose latest qualification is unqualified'),
 ('unreviewed_brands','brand','brands','brands','DATASET','Brands whose latest qualification is unreviewed or not assessed'),
 ('opportunities','opp','count','opportunities','DATASET','Opportunities with a stage version by the date'),
 ('open_opportunities','opp','count','opportunities','DATASET','Latest stage prospecting/contacted/proposal_sent/negotiating'),
 ('open_value','opp','sum_proposed','INR','DATASET','Sum of proposed value of open opportunities (face value, not cash)'),
 ('confirmed_deals','opp','count','opportunities','DATASET','Latest stage partner_confirmed'),
 ('confirmed_value','opp','sum_confirmed','INR','DATASET','Sum of confirmed value (cash + in-kind). NOT cash collected'),
 ('cash_type_value','opp','sum_confirmed','INR','DATASET','Confirmed value where support_type = cash. Still NOT cash collected'),
 ('in_kind_value','opp','sum_confirmed','INR','DATASET','Confirmed value where support_type = in_kind. Rs 0 cash'),
 ('avg_confirmed_deal','opp','avg_confirmed','INR','DATASET','Average confirmed value per confirmed deal'),
 ('avg_open_deal','opp','avg_proposed','INR','DATASET','Average proposed value per open opportunity'),
 ('lost_deals','opp','count','opportunities','DATASET','Latest stage lost'),
 ('lost_value','opp','sum_proposed','INR','DATASET','Proposed value of lost opportunities'),
 ('withdrawn_deals','opp','count','opportunities','DATASET','Latest stage withdrawn'),
 ('stale_open_opportunities','opp','count','opportunities','DATASET','Open opportunities more than 14 days in their current stage'),
 ('cash_signed','cash','sum_signed','INR','SIMULATED','Confirmed cash-type value in the simulated payment ledger'),
 ('cash_collected_before_fest','cash','sum_paid','INR','SIMULATED','Simulated payments received before fest opening and by the date'),
 ('cash_unpaid','cash','sum_unpaid','INR','SIMULATED','Simulated signed cash not yet received by the date'),
 ('cash_at_risk','cash','sum_risk','INR','SIMULATED','Simulated signed cash expected (or received) after fest opening'),
 ('cash_deals','cash','count','opportunities','SIMULATED','Confirmed cash deals in the simulated ledger'),
 ('brands_no_reply','composite','diff','brands','DATASET','brands_touched minus reply_brands'),
 ('win_rate','composite','ratio','ratio','DATASET','confirmed_deals / (confirmed + lost + withdrawn)'),
 ('meetings_per_100_sends','composite','ratio','per 100 sends','DATASET','100 x meetings_held / outreach_sent'),
 ('deals_per_10_meetings','composite','ratio','per 10 meetings','DATASET','10 x confirmed_deals / meetings_held'),
 ('positive_reply_rate','composite','ratio','ratio','DATASET','positive_reply_brands / brands_touched'),
 ('value_per_team_hour','composite','ratio','INR per hour','SIMULATED','confirmed_value / team_hours'),
 ('cash_at_risk_share','composite','ratio','ratio','SIMULATED','cash_at_risk / cash_signed')
$$;

create or replace function gc._match(p_metric text, f gc.fact) returns boolean language sql immutable as $$
  select case p_metric
    when 'outreach_sent' then f.pop='event' and f.event_type='outreach_sent'
    when 'replies' then f.pop='event' and f.event_type='replied'
    when 'meetings_booked' then f.pop='event' and f.event_type='meeting_booked'
    when 'meetings_held' then f.pop='event' and f.event_type='meeting_held'
    when 'opt_outs' then f.pop='event' and f.event_type='opt_out'
    when 'introductions' then f.pop='event' and f.event_type='introduction_received'
    when 'inbound_forms' then f.pop='event' and f.event_type='web_inbound'
    when 'interactions' then f.pop='event'
    when 'brands_touched' then f.pop='event'
    when 'contacts_touched' then f.pop='event' and f.contact_id is not null
    when 'reply_brands' then f.pop='event' and f.event_type='replied'
    when 'positive_reply_brands' then f.pop='event' and f.event_type='replied' and f.outcome='positive'
    when 'meeting_brands' then f.pop='event' and f.event_type='meeting_held'
    when 'team_hours' then f.pop='event'
    when 'brands_total' then f.pop='brand'
    when 'qualified_brands' then f.pop='brand' and f.qual_status='qualified'
    when 'engaged_brands' then f.pop='brand' and f.qual_status='engaged'
    when 'dormant_brands' then f.pop='brand' and f.qual_status='dormant'
    when 'unqualified_brands' then f.pop='brand' and f.qual_status='unqualified'
    when 'unreviewed_brands' then f.pop='brand' and f.qual_status in ('unreviewed','not_assessed')
    when 'opportunities' then f.pop='opp'
    when 'open_opportunities' then f.pop='opp' and f.stage in ('prospecting','contacted','proposal_sent','negotiating')
    when 'open_value' then f.pop='opp' and f.stage in ('prospecting','contacted','proposal_sent','negotiating')
    when 'avg_open_deal' then f.pop='opp' and f.stage in ('prospecting','contacted','proposal_sent','negotiating')
    when 'confirmed_deals' then f.pop='opp' and f.stage='partner_confirmed'
    when 'confirmed_value' then f.pop='opp' and f.stage='partner_confirmed'
    when 'avg_confirmed_deal' then f.pop='opp' and f.stage='partner_confirmed'
    when 'cash_type_value' then f.pop='opp' and f.stage='partner_confirmed' and f.support_type='cash'
    when 'in_kind_value' then f.pop='opp' and f.stage='partner_confirmed' and f.support_type='in_kind'
    when 'lost_deals' then f.pop='opp' and f.stage='lost'
    when 'lost_value' then f.pop='opp' and f.stage='lost'
    when 'withdrawn_deals' then f.pop='opp' and f.stage='withdrawn'
    when 'stale_open_opportunities' then f.pop='opp' and f.stage in ('prospecting','contacted','proposal_sent','negotiating') and f.days_in_stage > 14
    when 'cash_signed' then f.pop='cash'
    when 'cash_collected_before_fest' then f.pop='cash'
    when 'cash_unpaid' then f.pop='cash'
    when 'cash_at_risk' then f.pop='cash'
    when 'cash_deals' then f.pop='cash'
    else false end $$;

create or replace function gc._gkey(p_group_by text, f gc.fact) returns text language sql immutable as $$
  select case p_group_by
    when 'none' then 'all' when 'campaign' then f.campaign_id when 'channel' then f.channel when 'channel_group' then f.channel_group
    when 'owner' then f.owner_id when 'industry' then f.industry when 'brand' then f.brand_id when 'stage' then f.stage
    when 'support_type' then f.support_type when 'job_title' then f.job_title when 'qualification_status' then f.qual_status
    when 'event_type' then f.event_type
    when 'week' then to_char(date_trunc('week', f.ts at time zone 'Asia/Kolkata'), 'YYYY-MM-DD')
    when 'month' then to_char(date_trunc('month', f.ts at time zone 'Asia/Kolkata'), 'YYYY-MM') end $$;

create or replace function gc._glabel(p_group_by text, f gc.fact) returns text language sql immutable as $$
  select case p_group_by
    when 'none' then 'All' when 'campaign' then f.campaign_name when 'owner' then f.owner_name when 'brand' then f.brand_name
    else gc._gkey(p_group_by, f) end $$;

create or replace function gc._filter(p_filters jsonb, f gc.fact) returns boolean language sql immutable as $$
  select (p_filters->>'campaign_id' is null or f.campaign_id = p_filters->>'campaign_id')
     and (p_filters->>'channel' is null or f.channel = p_filters->>'channel')
     and (p_filters->>'channel_group' is null or f.channel_group = p_filters->>'channel_group')
     and (p_filters->>'owner_id' is null or f.owner_id = p_filters->>'owner_id')
     and (p_filters->>'industry' is null or f.industry = p_filters->>'industry')
     and (p_filters->>'brand_id' is null or f.brand_id = p_filters->>'brand_id')
     and (p_filters->>'stage' is null or f.stage = p_filters->>'stage')
     and (p_filters->>'support_type' is null or f.support_type = p_filters->>'support_type')
     and (p_filters->>'job_title' is null or f.job_title = p_filters->>'job_title') $$;
