-- Learning loops: copilot feedback -> lessons + regression cases; 2027 plan actuals -> Bayesian re-forecast + experiments.
create table if not exists gc.copilot_feedback (
  id bigserial primary key, ws text not null, created_at timestamptz not null default now(),
  question text not null, answer text, as_of date, rating smallint not null check (rating in (-1, 1)), comment text,
  meta jsonb not null default '{}', status text not null default 'new' check (status in ('new','lesson_proposed','lesson_active','dismissed')));
create index if not exists copilot_feedback_ws on gc.copilot_feedback (ws, created_at desc);

create table if not exists gc.copilot_lessons (
  id bigserial primary key, ws text, text text not null check (length(text) between 10 and 300),
  source_feedback_id bigint references gc.copilot_feedback(id) on delete set null,
  status text not null default 'proposed' check (status in ('proposed','active','retired','dismissed')),
  created_at timestamptz not null default now(), decided_at timestamptz);
create index if not exists copilot_lessons_ws on gc.copilot_lessons (ws, status);

create table if not exists gc.copilot_evals (
  id bigserial primary key, ws text not null, question text not null, as_of date not null, expect text not null,
  source_feedback_id bigint references gc.copilot_feedback(id) on delete set null, created_at timestamptz not null default now(),
  last_run_at timestamptz, last_pass boolean, last_reason text, last_answer text, runs int not null default 0, passes int not null default 0);
create index if not exists copilot_evals_ws on gc.copilot_evals (ws);

create table if not exists gc.ws_plan_actuals (
  ws text not null, week_no int not null check (week_no between 1 and 8), segment text not null check (segment in ('gcc','d2c','local','vc')),
  warm_intros int not null default 0 check (warm_intros between 0 and 500), cold_worked int not null default 0 check (cold_worked between 0 and 2000),
  inbound_leads int not null default 0 check (inbound_leads between 0 and 500),
  wins_warm int not null default 0 check (wins_warm between 0 and 200), wins_cold int not null default 0 check (wins_cold between 0 and 200), wins_inbound int not null default 0 check (wins_inbound between 0 and 200),
  signed_inr bigint not null default 0 check (signed_inr between 0 and 100000000), advance_inr bigint not null default 0 check (advance_inr between 0 and 100000000),
  cash_collected_inr bigint not null default 0 check (cash_collected_inr between 0 and 100000000),
  demo boolean not null default false, updated_at timestamptz not null default now(), primary key (ws, week_no, segment));

alter table gc.copilot_feedback enable row level security;
alter table gc.copilot_lessons enable row level security;
alter table gc.copilot_evals enable row level security;
alter table gc.ws_plan_actuals enable row level security;

-- feedback: a thumbs-down with a correction also becomes a regression case for this workspace
create or replace function gc.cmd_feedback(p_ws text, p_question text, p_answer text, p_as_of date, p_rating int, p_comment text, p_meta jsonb)
returns jsonb language plpgsql as $$
declare v_id bigint; v_eval bigint;
begin
  perform gc._ws_ok(p_ws);
  if p_rating not in (-1, 1) then raise exception 'rating must be 1 or -1'; end if;
  if length(coalesce(p_question, '')) < 2 then raise exception 'question is required'; end if;
  if length(coalesce(p_comment, '')) > 600 then raise exception 'comment too long (max 600)'; end if;
  if (select count(*) from gc.copilot_feedback where ws = p_ws and created_at > now() - interval '1 hour') >= 60 then raise exception 'too much feedback in one hour'; end if;
  insert into gc.copilot_feedback (ws, question, answer, as_of, rating, comment, meta)
  values (p_ws, left(p_question, 2000), left(p_answer, 4000), p_as_of, p_rating, nullif(trim(p_comment), ''), coalesce(p_meta, '{}'))
  returning id into v_id;
  if p_rating = -1 and length(trim(coalesce(p_comment, ''))) >= 5 and p_as_of is not null then
    insert into gc.copilot_evals (ws, question, as_of, expect, source_feedback_id)
    values (p_ws, left(p_question, 2000), p_as_of, left(trim(p_comment), 600), v_id) returning id into v_eval;
  end if;
  return jsonb_build_object('feedback_id', v_id, 'eval_id', v_eval);
end $$;

create or replace function gc.cmd_lesson_add(p_ws text, p_feedback_id bigint, p_text text)
returns jsonb language plpgsql as $$
declare v_id bigint;
begin
  perform gc._ws_ok(p_ws);
  if not exists (select 1 from gc.copilot_feedback where id = p_feedback_id and ws = p_ws) then raise exception 'feedback not found'; end if;
  insert into gc.copilot_lessons (ws, text, source_feedback_id) values (p_ws, left(trim(p_text), 300), p_feedback_id) returning id into v_id;
  update gc.copilot_feedback set status = 'lesson_proposed' where id = p_feedback_id;
  return jsonb_build_object('lesson_id', v_id, 'text', left(trim(p_text), 300), 'status', 'proposed');
end $$;

create or replace function gc.cmd_lesson_decide(p_ws text, p_id bigint, p_decision text)
returns jsonb language plpgsql as $$
declare v_status text := case p_decision when 'activate' then 'active' when 'retire' then 'retired' when 'dismiss' then 'dismissed' end;
begin
  perform gc._ws_ok(p_ws);
  if v_status is null then raise exception 'decision must be activate, retire or dismiss'; end if;
  update gc.copilot_lessons set status = v_status, decided_at = now() where id = p_id and ws = p_ws;
  if not found then raise exception 'lesson not found in this workspace'; end if;
  if v_status = 'active' and (select count(*) from gc.copilot_lessons where ws = p_ws and status = 'active') > 12 then
    raise exception 'a workspace can have at most 12 active lessons; retire one first';
  end if;
  update gc.copilot_feedback f set status = case v_status when 'active' then 'lesson_active' when 'dismissed' then 'dismissed' else f.status end
  from gc.copilot_lessons l where l.id = p_id and f.id = l.source_feedback_id;
  return jsonb_build_object('lesson_id', p_id, 'status', v_status);
end $$;

-- lessons the copilot applies: this workspace's active ones plus curated global ones (ws is null)
create or replace function gc.active_lessons(p_ws text) returns text[] language sql stable as $$
  select coalesce(array_agg(text order by id), '{}') from (
    select id, text from gc.copilot_lessons where status = 'active' and (ws = p_ws or ws is null) order by (ws is null), id desc limit 12) x $$;

create or replace function gc.cmd_eval_result(p_ws text, p_id bigint, p_pass boolean, p_answer text, p_reason text)
returns void language sql as $$
  update gc.copilot_evals set last_run_at = now(), last_pass = p_pass, last_answer = left(p_answer, 4000), last_reason = left(p_reason, 600),
    runs = runs + 1, passes = passes + case when p_pass then 1 else 0 end where id = p_id and ws = p_ws $$;

create or replace function gc.cmd_eval_delete(p_ws text, p_id bigint) returns jsonb language plpgsql as $$
begin
  perform gc._ws_ok(p_ws);
  delete from gc.copilot_evals where id = p_id and ws = p_ws;
  if not found then raise exception 'test case not found'; end if;
  return jsonb_build_object('deleted', p_id);
end $$;

create or replace function gc.learning(p_ws text) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'stats', (select jsonb_build_object('up', count(*) filter (where rating = 1), 'down', count(*) filter (where rating = -1), 'total', count(*)) from gc.copilot_feedback where ws = p_ws),
    'lessons', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'text', l.text, 'status', l.status, 'global', l.ws is null, 'created_at', l.created_at,
        'question', f.question, 'comment', f.comment) order by l.id desc)
      from gc.copilot_lessons l left join gc.copilot_feedback f on f.id = l.source_feedback_id
      where (l.ws = p_ws or (l.ws is null and l.status = 'active')) and l.status <> 'dismissed'), '[]'),
    'evals', coalesce((select jsonb_agg(to_jsonb(e) - 'ws' order by e.id desc) from gc.copilot_evals e where e.ws = p_ws), '[]'),
    'recent', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'question', question, 'rating', rating, 'comment', comment, 'status', status, 'created_at', created_at) order by id desc)
      from (select * from gc.copilot_feedback where ws = p_ws order by id desc limit 15) f), '[]')) $$;

-- 2027 plan actuals
create or replace function gc.cmd_plan_actuals(p_ws text, p_rows jsonb) returns jsonb language plpgsql as $$
declare r jsonb; n int := 0;
begin
  perform gc._ws_ok(p_ws);
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 32 then raise exception 'rows must be an array of at most 32 week x segment rows'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    insert into gc.ws_plan_actuals as a (ws, week_no, segment, warm_intros, cold_worked, inbound_leads, wins_warm, wins_cold, wins_inbound, signed_inr, advance_inr, cash_collected_inr, demo, updated_at)
    values (p_ws, (r->>'week_no')::int, r->>'segment', coalesce((r->>'warm_intros')::int, 0), coalesce((r->>'cold_worked')::int, 0), coalesce((r->>'inbound_leads')::int, 0),
      coalesce((r->>'wins_warm')::int, 0), coalesce((r->>'wins_cold')::int, 0), coalesce((r->>'wins_inbound')::int, 0),
      coalesce((r->>'signed_inr')::bigint, 0), coalesce((r->>'advance_inr')::bigint, 0), coalesce((r->>'cash_collected_inr')::bigint, 0), false, now())
    on conflict (ws, week_no, segment) do update set warm_intros = excluded.warm_intros, cold_worked = excluded.cold_worked, inbound_leads = excluded.inbound_leads,
      wins_warm = excluded.wins_warm, wins_cold = excluded.wins_cold, wins_inbound = excluded.wins_inbound, signed_inr = excluded.signed_inr,
      advance_inr = excluded.advance_inr, cash_collected_inr = excluded.cash_collected_inr, demo = false, updated_at = now();
    n := n + 1;
  end loop;
  if exists (select 1 from gc.ws_plan_actuals where ws = p_ws and (advance_inr > signed_inr * 1.0001 + 1)) then raise exception 'advance collected cannot exceed signed value'; end if;
  perform gc._audit(p_ws, 'user', 'plan_actuals', 'ws_plan_actuals', null, null, jsonb_build_object('rows', n), null);
  return jsonb_build_object('rows', n);
exception when invalid_text_representation or numeric_value_out_of_range or check_violation then
  raise exception 'actuals must be whole, non-negative numbers (week 1-8, segment gcc/d2c/local/vc)';
end $$;

create or replace function gc.cmd_plan_actuals_clear(p_ws text) returns jsonb language plpgsql as $$
declare n int;
begin
  perform gc._ws_ok(p_ws);
  delete from gc.ws_plan_actuals where ws = p_ws; get diagnostics n = row_count;
  perform gc._audit(p_ws, 'user', 'plan_actuals_clear', 'ws_plan_actuals', null, null, jsonb_build_object('rows', n), null);
  return jsonb_build_object('cleared', n);
end $$;

-- SIMULATED demo: three weeks that run below plan on warm intros and advances, so the learning loop has something to learn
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

create or replace function gc.plan_actuals(p_ws text) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'rows', coalesce((select jsonb_agg(to_jsonb(a) - 'ws' - 'updated_at' order by week_no, segment) from gc.ws_plan_actuals a where ws = p_ws), '[]'),
    'weeks_logged', (select coalesce(max(week_no), 0) from gc.ws_plan_actuals where ws = p_ws),
    'demo', (select coalesce(bool_or(demo), false) from gc.ws_plan_actuals where ws = p_ws),
    'totals', (select jsonb_build_object('warm_intros', coalesce(sum(warm_intros),0), 'cold_worked', coalesce(sum(cold_worked),0), 'inbound_leads', coalesce(sum(inbound_leads),0),
        'wins', coalesce(sum(wins_warm + wins_cold + wins_inbound),0), 'wins_warm', coalesce(sum(wins_warm),0), 'wins_cold', coalesce(sum(wins_cold),0), 'wins_inbound', coalesce(sum(wins_inbound),0),
        'signed_inr', coalesce(sum(signed_inr),0), 'advance_inr', coalesce(sum(advance_inr),0), 'cash_collected_inr', coalesce(sum(cash_collected_inr),0))
      from gc.ws_plan_actuals where ws = p_ws)) $$;
