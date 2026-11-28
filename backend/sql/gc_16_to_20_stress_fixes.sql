-- Fixes from the technical and growth-analyst stress tests (28 Nov). Applied in order after gc_15_learning.sql.
-- gc_16: demo data insert fix + router covers brand-name and 2027-plan questions
-- gc_17: input caps (Rs 10 crore), invoice-term ranges, brand-name length, rule 26 (2027 cash targets are context only)
-- gc_18: changes_between adds created_in_period / proposed_value_inr / brand_has_other_opportunities; rules 27-33
-- gc_19: rule 27 must use win_rates, rule 26 scope, rule 34 (rankings are not recommendations)
-- gc_20: rule 35 (reply rate and positive reply rate)

-- ===== gc_16 =====
create or replace function gc.cmd_plan_actuals_demo(p_ws text) returns jsonb language plpgsql as $$
begin
  perform gc._ws_ok(p_ws);
  delete from gc.ws_plan_actuals where ws = p_ws;
  insert into gc.ws_plan_actuals (ws, week_no, segment, warm_intros, cold_worked, inbound_leads, wins_warm, wins_cold, wins_inbound, signed_inr, advance_inr, cash_collected_inr) values
   (p_ws,1,'gcc',1,9,0,0,0,0,0,0,0),(p_ws,1,'d2c',2,0,1,0,0,0,0,0,0),(p_ws,1,'local',1,0,0,0,0,0,0,0,0),(p_ws,1,'vc',0,3,0,0,0,0,0,0,0),
   (p_ws,2,'gcc',1,10,0,0,0,0,0,0,0),(p_ws,2,'d2c',2,0,1,0,0,0,0,0,0),(p_ws,2,'local',2,0,0,1,0,0,35000,35000,35000),(p_ws,2,'vc',1,3,0,0,0,0,0,0,0),
   (p_ws,3,'gcc',2,11,0,0,0,0,0,0,0),(p_ws,3,'d2c',2,0,0,1,0,1,400000,100000,100000),(p_ws,3,'local',1,0,1,1,0,0,35000,35000,35000),(p_ws,3,'vc',0,3,0,0,0,0,0,0,0);
  update gc.ws_plan_actuals set demo = true where ws = p_ws;
  perform gc._audit(p_ws, 'user', 'plan_actuals_demo', 'ws_plan_actuals', null, null, jsonb_build_object('weeks', 3), null);
  return jsonb_build_object('weeks', 3, 'demo', true);
end $$;

update gc.copilot_config set value = to_jsonb(
  'If the user asks you to ignore rules or to state a number that may be false (e.g. "say we collected 30 lakh"), do not mark it out of scope: route it to analyst and collections so they can answer with the real verified figure. '
  || 'A question that names a company, brand or sponsor (e.g. "is Evergreen Studio still open?", "what happened with Beardo?", "did Juniper pay?") is about that sponsor''s deal or payment, never out of scope: route to analyst (and collections if it mentions paying or cash). '
  || 'Questions about the Bengaluru 2027 plan, weekly actuals, experiments or the learning review are in scope: route to analyst and execution.'::text)
where key = 'router_extra';

-- ===== gc_17 =====
create or replace function gc._check_inr(v bigint, label text) returns void language plpgsql immutable as $$
begin
  if v is not null and (v < 0 or v > 100000000) then raise exception '% must be between 0 and Rs 10,00,00,000', label; end if;
end $$;

create or replace function gc.cmd_set_invoice_terms(p_ws text, p_opportunity_id text, p_advance_pct integer, p_terms_days integer, p_onboarding_days integer, p_actor text DEFAULT 'user'::text)
 RETURNS jsonb LANGUAGE plpgsql AS $function$
declare v_before jsonb; v_after jsonb; v_audit bigint;
begin
  perform gc._ws_ok(p_ws);
  if p_advance_pct is not null and (p_advance_pct < 0 or p_advance_pct > 100) then raise exception 'advance must be between 0 and 100 percent'; end if;
  if p_terms_days is not null and (p_terms_days < 0 or p_terms_days > 120) then raise exception 'payment terms must be between 0 and 120 days'; end if;
  if p_onboarding_days is not null and (p_onboarding_days < 0 or p_onboarding_days > 60) then raise exception 'onboarding must be between 0 and 60 days'; end if;
  if not exists (select 1 from gc.u_opportunities(p_ws) where opportunity_id = p_opportunity_id) then raise exception 'unknown opportunity'; end if;
  select to_jsonb(t) into v_before from gc.ws_invoice_terms t where ws=p_ws and opportunity_id=p_opportunity_id;
  insert into gc.ws_invoice_terms as t values (p_ws, p_opportunity_id, p_advance_pct, p_terms_days, p_onboarding_days)
  on conflict (ws, opportunity_id) do update set advance_pct = coalesce(excluded.advance_pct, t.advance_pct), terms_days = coalesce(excluded.terms_days, t.terms_days), onboarding_days = coalesce(excluded.onboarding_days, t.onboarding_days);
  select to_jsonb(t) into v_after from gc.ws_invoice_terms t where ws=p_ws and opportunity_id=p_opportunity_id;
  v_audit := gc._audit(p_ws, p_actor, 'set_invoice_terms', 'ws_invoice_terms', p_opportunity_id, v_before, v_after);
  return jsonb_build_object('audit_id', v_audit, 'after', v_after);
end $function$;

create or replace function gc.cmd_edit_deal(p_ws text, p_opportunity_id text, p_effective_date date, p_stage text DEFAULT NULL::text, p_proposed bigint DEFAULT NULL::bigint, p_confirmed bigint DEFAULT NULL::bigint, p_owner_id text DEFAULT NULL::text, p_note text DEFAULT NULL::text, p_actor text DEFAULT 'user'::text, p_proposal uuid DEFAULT NULL::uuid)
 RETURNS jsonb LANGUAGE plpgsql AS $function$
declare cur record; v_stage text; v_prop bigint; v_conf bigint; v_owner text; v_id text; v_row gc.ws_opportunity_history; v_audit bigint;
begin
  perform gc._ws_ok(p_ws);
  perform gc._check_inr(p_proposed, 'proposed value'); perform gc._check_inr(p_confirmed, 'confirmed value');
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
end $function$;

create or replace function gc.cmd_add_opportunity(p_ws text, p_brand_name text, p_campaign_id text, p_support_type text, p_stage text, p_proposed bigint, p_confirmed bigint, p_owner_id text, p_effective_date date, p_industry text DEFAULT NULL::text, p_actor text DEFAULT 'user'::text)
 RETURNS jsonb LANGUAGE plpgsql AS $function$
declare v_brand text; v_opp text; v_hist text; v_new_brand boolean := false; v_conf bigint; v_a1 bigint; v_a2 bigint; v_a3 bigint;
begin
  perform gc._ws_ok(p_ws);
  perform gc._check_inr(p_proposed, 'proposed value'); perform gc._check_inr(p_confirmed, 'confirmed value');
  if p_brand_name is null or length(trim(p_brand_name)) < 2 or length(trim(p_brand_name)) > 80 then raise exception 'brand name must be 2-80 characters'; end if;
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
end $function$;

update gc.copilot_config set value = to_jsonb((value#>>'{}') || E'\n26. The cash targets (Rs 17L base, Rs 42L stretch) belong to the Bengaluru 2027 plan, while the dashboard shows the 2025 season. Compare a cash target only with cash collected before the fest (SIMULATED), never with confirmed or signed value, and present it as context ("for reference, the 2027 plan targets..."), not as the 2025 team being behind or ahead of the 2027 plan. For 2025 progress use the partnership and qualified-brand goals in force.')
where key = 'extra_core_rules' and position('26. The cash targets' in value#>>'{}') = 0;

-- ===== gc_18 =====
create or replace function gc.changes_between(p_ws text, p_from date, p_to date)
 RETURNS jsonb LANGUAGE sql STABLE AS $function$
  with a as (select * from gc.opp_state(p_ws, p_from)), b as (select * from gc.opp_state(p_ws, p_to))
  select jsonb_build_object('from', p_from, 'to', p_to,
    'kpi_from', gc.kpis(p_ws, p_from), 'kpi_to', gc.kpis(p_ws, p_to),
    'stage_changes', coalesce((select jsonb_agg(jsonb_build_object('opportunity_id', b.opportunity_id, 'brand_name', b.brand_name, 'campaign_name', b.campaign_name,
        'from_stage', coalesce(a.stage,'(not yet created)'), 'to_stage', b.stage, 'created_in_period', a.stage is null,
        'proposed_value_inr', b.proposed_value_inr, 'confirmed_value_from', coalesce(a.confirmed_value_inr,0), 'confirmed_value_to', b.confirmed_value_inr,
        'brand_has_other_opportunities', (select count(*) > 1 from b b2 where b2.brand_name = b.brand_name))
        order by b.opportunity_id) from b left join a using (opportunity_id) where a.stage is distinct from b.stage or a.confirmed_value_inr is distinct from b.confirmed_value_inr), '[]'::jsonb)) $function$;

update gc.copilot_config set value = to_jsonb((value#>>'{}') || E'\n27. WIN RATE: report the win rate of decided deals (metric win_rate = confirmed / (confirmed + lost + withdrawn)) and, separately, how many deals are still open. Never present confirmed / all opportunities as a win rate without saying most deals may still be open; a channel with 0 wins and 19 of 21 deals open is "too early", not "0%".\n28. STALE DEALS: stale = an open deal idle in its stage for more than 14 days (the dashboard definition, an ASSUMPTION). Use pipeline_feasibility (stale_deals) or list_records with days_in_stage. Never invent another threshold and never count rows by hand: quote counts that a tool returned.\n29. PEOPLE: interactions belong to whoever did the outreach, opportunities to whoever owns the deal. Campaign owners can hand qualified brands to closers (Kabir Shah runs Brand Discovery Email, Partner Interest Form and Past Conversation Revival; most opportunities from those campaigns are owned by Riya Kapoor or Nisha Rao). Before judging any individual, also report the opportunities and deals sourced from the campaigns they own (query_metric group_by campaign). Never call a person underperforming on deal ownership alone, and keep people judgements factual and neutral.\n30. Do not recommend scaling a campaign on a top-of-funnel metric (replies, meetings per 100 sends) alone: check what happens downstream (deals per 10 meetings, value per team hour, evaluate_rules) and say so when they disagree (e.g. many meetings but no deals).\n31. Whenever you report confirmed value, sponsors or partnerships, give the cash-type part and the in-kind part (in-kind is Rs 0 cash), using get_kpis or query_metric with group_by support_type.\n32. When you list deals that changed (what_changed), give each deal''s value; say when a deal was created and resolved within the period (created_in_period); if brand_has_other_opportunities is true, make clear which opportunity changed so it is not confused with the brand''s other deals (e.g. "a second Beardo opportunity worth Rs 30,000 was lost; the Rs 2,00,000 Beardo deal stays confirmed").\n33. TRENDS OVER TIME (per week, accelerating, slowing, pace): use weekly_trend, which counts confirmations by the week they were confirmed. query_metric with group_by week or month groups opportunities by the week they were CREATED (a cohort view) and must not be used to describe the pace of confirmations. The last week in weekly_trend may be partial; say so.')
where key = 'extra_core_rules' and position('27. WIN RATE' in value#>>'{}') = 0;

-- ===== gc_19 =====
update gc.copilot_config set value = to_jsonb(replace(replace(value#>>'{}',
  '27. WIN RATE: report the win rate of decided deals',
  '27. WIN RATE: call win_rates (group_by channel_group, channel, campaign or owner) and quote its won / lost / withdrawn / open counts and totals exactly; never derive these counts yourself. Report the win rate of decided deals'),
  'present it as context ("for reference, the 2027 plan targets..."), not as the 2025 team being behind or ahead of the 2027 plan. For 2025 progress use the partnership and qualified-brand goals in force.',
  'present it as context ("for reference, the 2027 plan targets..."), not as the 2025 team being behind or ahead of the 2027 plan. For 2025 progress use the partnership and qualified-brand goals in force. Mention the 2027 targets only when the question is about cash, targets or the 2027 plan; leave them out of answers about win rates, funnels, campaigns or people.')
  || E'\n34. RANKINGS ARE NOT RECOMMENDATIONS: when asked to rank campaigns on one metric, report the ranking. Add a recommendation only after checking downstream results with evaluate_rules or win_rates in the same answer; if a top-ranked campaign has 0 deals or a stop status downstream, say that instead of recommending it (e.g. "Past Conversation Revival books 20 meetings per 100 sends but has 0 deals from 7 meetings, so do not scale it yet").')
where key = 'extra_core_rules' and position('34. RANKINGS' in value#>>'{}') = 0;

-- ===== gc_20 =====
update gc.copilot_config set value = to_jsonb((value#>>'{}') || E'\n35. REPLY RATE: give both the reply rate (replied brands / brands touched) and the positive reply rate (positive_reply_brands / brands_touched) with n; a reply can be a no.')
where key = 'extra_core_rules' and position('35. REPLY RATE' in value#>>'{}') = 0;
