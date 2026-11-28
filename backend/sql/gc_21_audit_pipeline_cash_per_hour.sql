-- gc_21 (28 Nov audit): rank open deals by expected COLLECTIBLE pre-fest cash per remaining hour, and give a
-- conservative signing deadline next to the typical one.
--
-- expected_collectible_inr = P(confirm) x the part of the deal that arrives before the fest if signed today
--   (advance when the deal is ready, balance after its terms; SIMULATED timing per deal, as in the ledger). In-kind = 0.
-- remaining_hours = all-in hours per brand for the deal's channel (2025 calibration: cold 2.88 h, warm 6.06 h,
--   inbound 5.58 h, same as the 2027 model) x share of the sale still to do by stage (ASSUMPTION: prospecting 100%,
--   contacted 75%, proposal sent 50%, negotiating 25%).
-- sign_by (typical) = last day to sign for the FIRST payment to land before the fest with this deal's simulated
--   onboarding and terms, paid on time. sign_by_conservative = slowest onboarding in the mix, the longest term in the
--   mix when there is no advance, and the maximum late payment (10 days).
drop function if exists gc.pipeline(text, date);
create function gc.pipeline(p_ws text, p_as_of date)
 returns table(opportunity_id text, brand_name text, campaign_name text, channel_group text, owner_name text, stage text, support_type text,
   proposed_value_inr bigint, days_in_stage integer, stale boolean, p_confirm numeric, weighted_value numeric, expected_cash_date date,
   cash_before_fest_feasible boolean, is_new boolean, sign_by date, days_left_to_sign integer, cycle_days integer,
   advance_pct integer, terms_days integer, expected_collectible_inr numeric, remaining_hours numeric, cash_per_hour numeric,
   sign_by_conservative date, days_left_conservative integer)
 language sql stable
as $function$
  with wr as (select w.channel_group cg, w.p_win from gc.win_rates(p_ws, p_as_of) w),
  wall as (select p_win from wr where cg = 'all'),
  med as (select coalesce(percentile_cont(0.5) within group (order by d), 10) md from gc.stage_outcomes(p_ws, p_as_of) s, unnest(s.days_to_confirm) d),
  fest as (select ((gc.setting(p_ws,'fest_start')#>>'{}')::timestamptz at time zone 'Asia/Kolkata')::date fd,
                  gc.setting(p_ws,'sim_terms_mix') tm, gc.setting(p_ws,'sim_advance_mix') am,
                  (gc.setting(p_ws,'sim_onboarding_days')->>'min')::int omin, (gc.setting(p_ws,'sim_onboarding_days')->>'max')::int omax,
                  (select max(k::int) from jsonb_object_keys(gc.setting(p_ws,'sim_terms_mix')) k) tmax),
  x as (
    select o.*, med.md, fest.fd, fest.omax, fest.tmax,
      fest.omin + gc.h(o.opportunity_id,'onb') % (fest.omax-fest.omin+1) as onb,
      gc.pick(fest.am, gc.h(o.opportunity_id,'adv')) as adv,
      gc.pick(fest.tm, gc.h(o.opportunity_id,'terms')) as terms,
      coalesce((select p_win from wr where wr.cg = o.channel_group), (select p_win from wall), 0.5) * case when o.days_in_stage > 14 then 0.6 else 1 end as p,
      (case o.channel_group when 'warm' then 6.06 when 'inbound' then 5.58 else 2.88 end)
        * (case o.stage when 'prospecting' then 1.0 when 'contacted' then 0.75 when 'proposal_sent' then 0.5 when 'negotiating' then 0.25 else 1.0 end) as rem_h
    from gc.opp_state(p_ws, p_as_of) o cross join med cross join fest
    where o.is_open),
  y as (
    select x.*, 1 + onb + case when adv > 0 then 0 else terms end as pay_lag,
      1 + omax + case when adv > 0 then 0 else tmax end + 10 as pay_lag_cons,
      p_as_of + ceil(md)::int + 1 + onb as ready_d
    from x)
  select opportunity_id, brand_name, campaign_name, channel_group, owner_name, stage, support_type, proposed_value_inr, days_in_stage,
    days_in_stage > 14, round(p, 4), round(proposed_value_inr * p),
    p_as_of + ceil(md)::int + pay_lag,
    support_type = 'cash' and (p_as_of + ceil(md)::int + pay_lag) < fd,
    is_new,
    case when support_type = 'cash' then fd - pay_lag - 1 end,
    case when support_type = 'cash' then (fd - pay_lag - 1) - p_as_of end,
    pay_lag,
    adv, terms,
    case when support_type = 'cash' then round(p * proposed_value_inr * (
      (case when ready_d < fd then adv / 100.0 else 0 end) + (case when adv < 100 and ready_d + terms < fd then 1 - adv / 100.0 else 0 end))) else 0 end,
    round(rem_h, 2),
    case when support_type = 'cash' then round(p * proposed_value_inr * (
      (case when ready_d < fd then adv / 100.0 else 0 end) + (case when adv < 100 and ready_d + terms < fd then 1 - adv / 100.0 else 0 end)) / rem_h) else 0 end,
    case when support_type = 'cash' then fd - pay_lag_cons - 1 end,
    case when support_type = 'cash' then (fd - pay_lag_cons - 1) - p_as_of end
  from y
  order by 23 desc, proposed_value_inr desc, opportunity_id
$function$;

-- 2027 plan model v2 outputs (backend/model/slide1_results.json, 10,000 seeded runs).
update gc.settings_default set value = value
  || jsonb_build_object(
    'model_version', 'v2 (28 Nov audit: capacity enforced per run, cash-per-hour ranking, ops queue)',
    'base_cash_p10_inr', 979163, 'base_cash_p50_inr', 1776061, 'base_cash_p90_inr', 2730510,
    'base_signed_p50_inr', 3682519, 'base_wins_p50', 20, 'base_collect_ratio', 0.49, 'base_p_hit_28L', 0.083,
    'base_prospects_worked', 184,
    'stretch_cash_p10_inr', 2793792, 'stretch_cash_p50_inr', 4190885, 'stretch_cash_p90_inr', 5785759,
    'stretch_signed_p50_inr', 6138204, 'stretch_wins_p50', 33, 'stretch_collect_ratio', 0.68, 'stretch_p_hit_42L', 0.498,
    'cumulative_p50_inr_as_levers_are_added_in_order', jsonb_build_object('1_base', 1776061, '2_plus_volume_and_productivity', 1799567,
      '3_plus_warm_intros_x1_8', 2861178, '4_plus_gcc_5L', 2919275, '5_plus_advance_net15', 3707677, '6_plus_docs_at_signing_equals_stretch', 4190885),
    'single_lever_on_top_of_base_p50_inr', jsonb_build_object('volume_and_productivity_only', 1778612, 'warm_intros_x1_8_only', 2820907,
      'gcc_5L_only', 1814825, 'advance_net15_only', 2290975, 'docs_at_signing_only', 1997039),
    'latest_signing_dates_full_amount_before_opening', jsonb_build_object(
      'current_terms_typical', jsonb_build_object('gcc', '2026-12-24', 'd2c', '2027-01-07', 'local', '2027-01-11', 'vc', '2027-01-03'),
      'current_terms_conservative', jsonb_build_object('gcc', 'not possible (2026-11-22 is before selling starts)', 'd2c', '2026-12-10', 'local', '2026-12-15', 'vc', '2026-12-06'),
      'with_levers_typical', jsonb_build_object('gcc', '2027-01-15', 'd2c', '2027-01-24', 'local', '2027-02-13', 'vc', '2027-01-22'),
      'with_levers_conservative', jsonb_build_object('gcc', '2027-01-05', 'd2c', '2027-01-14', 'local', '2027-02-03', 'vc', '2027-01-12')),
    'why_base_is_below_28L', jsonb_build_array(
      'only about 49% of signed value arrives before opening on current payment behaviour (advance mix and 30-45 day terms)',
      'GCC onboarding takes 10-20 business days: on current terms a GCC deal must sign by about 24 Dec, and on the conservative path (slow onboarding, 45-day terms, late payment) cannot pay in full before opening at all',
      'warm-intro supply is the binding constraint: 720 growth hours already cover every warm intro and inbound lead, and the rest goes to cold outreach (184 of 400 prospects worked)',
      'cold outreach converted 0 of 148 brands in 2025, so extra hours or prospect volume add almost nothing (20 h/week instead of 15 adds about Rs 0.1L)'))
where key = 'plan_2027';

-- App targets are the P50s of the base and stretch cases, rounded to Rs 10,000 (they belong to the 2027 plan only).
update gc.settings_default set value = to_jsonb(1780000) where key = 'cash_target_base';
update gc.settings_default set value = to_jsonb(4190000) where key = 'cash_target_stretch';

-- Copilot rule 26: 2027 targets are never compared with any 2025 figure.
update gc.copilot_config set value = to_jsonb(regexp_replace(value#>>'{}',
  '26\. The cash targets[^\n]*',
  '26. The cash targets (Rs 17.8L base, Rs 41.9L stretch) are outputs of the Bengaluru 2027 plan model. The dashboard shows the 2025 season, which had no cash target. Never compare any 2025 figure (cash collected, signed value, forecast, probability) with a 2027 target, and never say the 2025 team is behind or ahead of it. Mention the 2027 targets only when the question is about the 2027 plan, and then label them as 2027 plan figures. For 2025 progress use the partnership and qualified-brand goals in force.'))
where key = 'extra_core_rules';
