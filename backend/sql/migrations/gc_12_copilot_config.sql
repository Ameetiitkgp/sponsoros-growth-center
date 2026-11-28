
create table if not exists gc.copilot_config (key text primary key, value jsonb not null, note text, updated_at timestamptz not null default now());
insert into gc.copilot_config (key, value, note) values
 ('models', '["gemini-flash-latest","gemini-flash-lite-latest"]', 'tried in order; fallback on 429/5xx/timeout'),
 ('agent_generation', '{"thinkingConfig":{"thinkingLevel":"low"}}', 'generationConfig merged into every agent call'),
 ('router_generation', '{"thinkingConfig":{"thinkingLevel":"minimal"}}', 'generationConfig merged into router call'),
 ('max_steps', '6', 'max tool-calling rounds per agent'),
 ('request_timeout_ms', '40000', 'per LLM HTTP call'),
 ('extra_core_rules', '""', 'appended to the shared system prompt (tuning without redeploy)')
on conflict (key) do nothing;
revoke all on gc.copilot_config from anon, authenticated;
