
-- Each reviewer browser gets its own workspace id (ws). Base data is never mutated.
create table gc.ws_brands (ws text not null, brand_id text not null, brand_name text not null, industry text, owner_id text, created_at timestamptz not null default now(), primary key (ws, brand_id));
create table gc.ws_opportunities (ws text not null, opportunity_id text not null, opportunity_name text, brand_id text not null, campaign_id text not null, support_type text not null check (support_type in ('cash','in_kind')), created_at timestamptz not null, primary key (ws, opportunity_id));
create table gc.ws_opportunity_history (ws text not null, history_id text not null, opportunity_id text not null, stage text not null check (stage in ('prospecting','contacted','proposal_sent','negotiating','partner_confirmed','lost','withdrawn')), proposed_value_inr bigint not null default 0 check (proposed_value_inr >= 0), confirmed_value_inr bigint not null default 0 check (confirmed_value_inr >= 0), owner_id text, effective_at timestamptz not null, note text, created_at timestamptz not null default clock_timestamp(), primary key (ws, history_id));
create table gc.ws_campaigns (ws text not null, campaign_id text not null, campaign_name text, channel text, channel_group text check (channel_group in ('cold','warm','inbound','planned')), objective text, owner_id text, status text not null default 'active' check (status in ('active','paused','stopped','planned')), weekly_hours numeric check (weekly_hours >= 0), planned_start_at timestamptz, planned_end_at timestamptz, created_at timestamptz not null default now(), primary key (ws, campaign_id));
create table gc.ws_interactions (ws text not null, interaction_id text not null, brand_id text not null, contact_id text, campaign_id text not null, owner_id text, channel text, event_type text not null check (event_type in ('outreach_sent','delivered','replied','meeting_booked','meeting_held','opt_out','introduction_received','web_inbound')), outcome text, summary text, occurred_at timestamptz not null, created_at timestamptz not null default now(), primary key (ws, interaction_id));
create table gc.ws_invoice_terms (ws text not null, opportunity_id text not null, advance_pct int check (advance_pct between 0 and 100), terms_days int check (terms_days between 0 and 120), onboarding_days int check (onboarding_days between 0 and 60), primary key (ws, opportunity_id));

create table gc.tasks (task_id uuid primary key default gen_random_uuid(), ws text not null, title text not null check (length(title) between 3 and 200), description text, owner_id text, due_on date, status text not null default 'todo' check (status in ('todo','in_progress','done')), priority text not null default 'medium' check (priority in ('low','medium','high')), campaign_id text, opportunity_id text, source text not null default 'manual' check (source in ('manual','copilot')), proposal_id uuid, deleted boolean not null default false, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create index on gc.tasks (ws);
create table gc.proposals (proposal_id uuid primary key default gen_random_uuid(), ws text not null, kind text not null check (kind in ('create_task','update_deal','update_campaign','update_rule','update_setting')), payload jsonb not null, rationale text, evidence jsonb, status text not null default 'proposed' check (status in ('proposed','approved','rejected','undone')), applied_ref jsonb, created_at timestamptz not null default now(), decided_at timestamptz);
create index on gc.proposals (ws);
create table gc.audit (id bigserial primary key, ws text not null, actor text not null, action text not null, entity text not null, entity_id text, before jsonb, after jsonb, proposal_id uuid, at timestamptz not null default now());
create index on gc.audit (ws, at desc);

create table gc.settings_default (key text primary key, value jsonb not null, label text not null, unit text, provenance text not null default 'ASSUMPTION', note text);
create table gc.ws_settings (ws text not null, key text not null references gc.settings_default, value jsonb not null, primary key (ws, key));

create table gc.rules (rule_id text primary key, applies_to text not null, metric text not null, label text not null, direction text not null check (direction in ('higher_better','lower_better')), scale_at numeric not null, stop_at numeric not null, min_sample int not null, sample_metric text not null, action_scale text, action_change text, action_stop text, provenance text not null default 'ASSUMPTION');
create table gc.ws_rules (ws text not null, rule_id text not null references gc.rules, scale_at numeric, stop_at numeric, min_sample int, primary key (ws, rule_id));

insert into gc.settings_default (key, value, label, unit, provenance, note) values
 ('fest_start', '"2025-04-12T10:00:00+05:30"', 'Festival opening (cash deadline)', 'timestamp', 'DATASET', 'event_starts_at from the Event sheet'),
 ('cash_target_base', '3000000', 'Cash-before-fest target (base)', 'INR', 'ASSUMPTION', 'Placeholder: replace with the Slide 1 base case'),
 ('cash_target_stretch', '4500000', 'Cash-before-fest target (stretch)', 'INR', 'ASSUMPTION', 'Placeholder: replace with the Slide 1 stretch case'),
 ('team_hours_per_week', '60', 'Sponsorship team hours per week', 'hours', 'ASSUMPTION', '4 people x 15 h'),
 ('min_per_email_send', '20', 'Minutes per cold email send', 'minutes', 'ASSUMPTION', 'research + personalisation'),
 ('min_per_linkedin_send', '25', 'Minutes per LinkedIn send', 'minutes', 'ASSUMPTION', null),
 ('min_per_intro', '45', 'Minutes per introduction or inbound handled', 'minutes', 'ASSUMPTION', null),
 ('min_per_reply', '10', 'Minutes per reply handled', 'minutes', 'ASSUMPTION', null),
 ('min_per_meeting', '90', 'Minutes per meeting held (incl. prep)', 'minutes', 'ASSUMPTION', null),
 ('sim_advance_mix', '{"0":50,"50":35,"100":15}', 'Simulated advance-payment mix (% of deals)', '% of deals', 'SIMULATED', 'deterministic by opportunity id'),
 ('sim_terms_mix', '{"0":15,"15":25,"30":45,"45":15}', 'Simulated payment terms mix (% of deals)', '% of deals', 'SIMULATED', 'days after vendor onboarding'),
 ('sim_onboarding_days', '{"min":3,"max":17}', 'Simulated vendor onboarding days', 'days', 'SIMULATED', 'GST/PAN/PO setup before any payment'),
 ('sim_late_share', '30', 'Simulated share of payments that arrive late', '%', 'SIMULATED', 'late by 1-10 days');

insert into gc.rules values
 ('R1','campaigns with sends','meetings_per_100_sends','Meetings per 100 outreach sends','higher_better',10,5,100,'outreach_sent','Scale: add send capacity','Change: rewrite pitch / retarget list','Stop: move hours to warm or inbound channels','ASSUMPTION'),
 ('R2','all campaigns','deals_per_10_meetings','Confirmed deals per 10 meetings held','higher_better',3,1,5,'meetings_held','Scale: book more meetings here','Change: improve proposal and follow-up','Stop: meetings here are not converting','ASSUMPTION'),
 ('R3','all campaigns','positive_reply_rate','Positive-reply brands / brands touched','higher_better',0.40,0.15,20,'brands_touched','Scale','Change: refine targeting','Stop','ASSUMPTION'),
 ('R4','all campaigns','value_per_team_hour','Confirmed value per team-hour (SIMULATED hours)','higher_better',5000,1000,10,'team_hours','Scale: shift hours here','Change','Stop: lowest return on team time','ASSUMPTION'),
 ('R5','portfolio','cash_at_risk_share','Signed cash at risk of arriving after fest / signed cash (SIMULATED)','lower_better',0.10,0.25,1,'cash_deals','Healthy','Watch: chase invoices','Collections sprint: chase every unpaid invoice now','ASSUMPTION');
