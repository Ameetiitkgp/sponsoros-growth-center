
create schema if not exists src;
create schema if not exists gc;
comment on schema src is 'Original Sponsor Dataset.xlsx rows exactly as supplied (duplicates included). Never modified.';
comment on schema gc is 'Growth Center: clean base tables, reviewer workspace overlays, metric functions.';

-- ===== src: verbatim sheets =====
create table src.event (event_name text, history_start date, history_end date, event_starts_at timestamptz, event_ends_at timestamptz, timezone text, currency text, fictional boolean);
create table src.targets (effective_at timestamptz, qualified_brands_goal int, confirmed_partnerships_goal int, target_version text);
create table src.brands (brand_name text, industry text, owner_name text, created_at timestamptz, brand_id text, owner_id text);
create table src.sponsor_contacts (contact_name text, job_title text, brand_name text, created_at timestamptz, contact_id text, brand_id text);
create table src.sponsor_campaigns (campaign_name text, channel text, objective text, audience text, owner_name text, planned_start_at timestamptz, planned_end_at timestamptz, created_at timestamptz, sponsor_campaign_id text, owner_id text);
create table src.sponsor_interactions (row_no int, brand_name text, contact_name text, campaign_name text, channel text, event_type text, outcome text, summary text, occurred_at timestamptz, interaction_id text, attempt_id text, origin_interaction_id text, brand_id text, contact_id text, sponsor_campaign_id text, owner_id text);
create table src.brand_qualification (row_no int, brand_name text, qualification_status text, reason text, source_campaign_name text, effective_at timestamptz, history_id text, brand_id text, sponsor_campaign_id text);
create table src.partner_opportunities (opportunity_name text, brand_name text, primary_contact_name text, originating_campaign_name text, support_type text, created_at timestamptz, opportunity_id text, brand_id text, primary_contact_id text, sponsor_campaign_id text);
create table src.opportunity_history (row_no int, opportunity_name text, brand_name text, stage text, proposed_value_inr bigint, confirmed_value_inr bigint, owner_name text, effective_at timestamptz, history_id text, opportunity_id text, brand_id text, owner_id text);
create table src.sponsor_activations (brand_name text, opportunity_name text, attendee_campaign_name text, activation_note text, linked_at timestamptz, activation_id text, brand_id text, opportunity_id text, attendee_campaign_id text);

-- ===== gc base (deduplicated, immutable) =====
create table gc.team (owner_id text primary key, owner_name text not null);
create table gc.brands (brand_id text primary key, brand_name text not null, industry text, owner_id text, created_at timestamptz not null);
create table gc.contacts (contact_id text primary key, contact_name text, job_title text, brand_id text not null, created_at timestamptz not null);
create table gc.campaigns (campaign_id text primary key, campaign_name text not null, channel text not null, channel_group text not null check (channel_group in ('cold','warm','inbound','planned')), objective text, audience text, owner_id text, planned_start_at timestamptz, planned_end_at timestamptz, created_at timestamptz not null);
create table gc.interactions (interaction_id text primary key, attempt_id text, origin_interaction_id text, brand_id text not null, contact_id text, campaign_id text not null, owner_id text, channel text, event_type text not null, outcome text, summary text, occurred_at timestamptz not null);
create table gc.qualification_history (history_id text primary key, brand_id text not null, campaign_id text, qualification_status text not null, reason text, effective_at timestamptz not null);
create table gc.opportunities (opportunity_id text primary key, opportunity_name text, brand_id text not null, primary_contact_id text, campaign_id text not null, support_type text not null check (support_type in ('cash','in_kind')), created_at timestamptz not null);
create table gc.opportunity_history (history_id text primary key, opportunity_id text not null references gc.opportunities, stage text not null, proposed_value_inr bigint not null default 0, confirmed_value_inr bigint not null default 0, owner_id text, effective_at timestamptz not null);
create table gc.targets (target_version text primary key, effective_at timestamptz not null, qualified_brands_goal int not null, confirmed_partnerships_goal int not null);
create table gc.activations (activation_id text primary key, brand_id text, opportunity_id text, attendee_campaign_id text, attendee_campaign_name text, activation_note text, linked_at timestamptz);
create table gc.event (event_name text primary key, history_start date, history_end date, event_starts_at timestamptz, event_ends_at timestamptz);

create index on gc.interactions (occurred_at);
create index on gc.interactions (brand_id);
create index on gc.opportunity_history (opportunity_id, effective_at);
create index on gc.qualification_history (brand_id, effective_at);
