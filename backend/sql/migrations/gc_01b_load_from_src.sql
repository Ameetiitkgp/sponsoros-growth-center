-- gc_01b: load the verified dataset from src.* into the gc.* base tables.
-- Idempotent (on conflict do nothing). Needs src.* to be loaded first (the dataset is confidential and is NOT in this repo;
-- load it with the loaders you were given, then run this file). Reconstructed from the live load and verified by row hashes
-- (see HARDENING.md, section "Clean-environment rebuild").
-- Rules: ids are carried over; sponsor_campaign_id becomes campaign_id; exact duplicate source rows (same id) keep the first row_no;
-- channel_group is derived from channel (email, linkedin = cold; introduction = warm; web_inbound = inbound).

insert into gc.team (owner_id, owner_name)
select distinct owner_id, owner_name from (
  select owner_id, owner_name from src.brands
  union select owner_id, owner_name from src.sponsor_campaigns
  union select owner_id, owner_name from src.opportunity_history) x
where owner_id is not null
on conflict do nothing;

insert into gc.event (event_name, history_start, history_end, event_starts_at, event_ends_at)
select event_name, history_start, history_end, event_starts_at, event_ends_at from src.event on conflict do nothing;

insert into gc.targets (target_version, effective_at, qualified_brands_goal, confirmed_partnerships_goal)
select target_version, effective_at, qualified_brands_goal, confirmed_partnerships_goal from src.targets on conflict do nothing;

insert into gc.brands (brand_id, brand_name, industry, owner_id, created_at)
select brand_id, brand_name, industry, owner_id, created_at from src.brands on conflict do nothing;

insert into gc.contacts (contact_id, contact_name, job_title, brand_id, created_at)
select contact_id, contact_name, job_title, brand_id, created_at from src.sponsor_contacts on conflict do nothing;

insert into gc.campaigns (campaign_id, campaign_name, channel, channel_group, objective, audience, owner_id, planned_start_at, planned_end_at, created_at)
select sponsor_campaign_id, campaign_name, channel,
       case channel when 'email' then 'cold' when 'linkedin' then 'cold' when 'introduction' then 'warm' when 'web_inbound' then 'inbound' end,
       objective, audience, owner_id, planned_start_at, planned_end_at, created_at
from src.sponsor_campaigns on conflict do nothing;

insert into gc.interactions (interaction_id, attempt_id, origin_interaction_id, brand_id, contact_id, campaign_id, owner_id, channel, event_type, outcome, summary, occurred_at)
select distinct on (interaction_id) interaction_id, attempt_id, origin_interaction_id, brand_id, contact_id, sponsor_campaign_id, owner_id, channel, event_type, outcome, summary, occurred_at
from src.sponsor_interactions order by interaction_id, row_no on conflict do nothing;

insert into gc.qualification_history (history_id, brand_id, campaign_id, qualification_status, reason, effective_at)
select distinct on (history_id) history_id, brand_id, sponsor_campaign_id, qualification_status, reason, effective_at
from src.brand_qualification order by history_id, row_no on conflict do nothing;

insert into gc.opportunities (opportunity_id, opportunity_name, brand_id, primary_contact_id, campaign_id, support_type, created_at)
select opportunity_id, opportunity_name, brand_id, primary_contact_id, sponsor_campaign_id, support_type, created_at
from src.partner_opportunities on conflict do nothing;

insert into gc.opportunity_history (history_id, opportunity_id, stage, proposed_value_inr, confirmed_value_inr, owner_id, effective_at)
select distinct on (history_id) history_id, opportunity_id, stage, proposed_value_inr, confirmed_value_inr, owner_id, effective_at
from src.opportunity_history order by history_id, row_no on conflict do nothing;

insert into gc.activations (activation_id, brand_id, opportunity_id, attendee_campaign_id, attendee_campaign_name, activation_note, linked_at)
select activation_id, brand_id, opportunity_id, attendee_campaign_id, attendee_campaign_name, activation_note, linked_at
from src.sponsor_activations on conflict do nothing;
