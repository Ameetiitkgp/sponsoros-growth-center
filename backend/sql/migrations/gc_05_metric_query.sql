
create or replace function gc._mq(p_ws text, p_as_of date, p_metric text, p_group_by text, p_filters jsonb)
returns table(group_key text, group_label text, value numeric, n bigint, record_ids text[])
language plpgsql stable as $$
declare v_agg text;
begin
  select agg into v_agg from gc.metric_catalog() where metric = p_metric and population <> 'composite';
  if v_agg is null then raise exception 'unknown simple metric %', p_metric; end if;
  return query
  with f as (select x from gc.facts(p_ws, p_as_of) x),
  m as (select (x).*, gc._gkey(p_group_by, x) gk, gc._glabel(p_group_by, x) gl from f where gc._match(p_metric, x) and gc._filter(coalesce(p_filters,'{}'::jsonb), x))
  select coalesce(m.gk,'(none)'), coalesce(max(m.gl), '(none)'),
    (case v_agg
      when 'count' then count(*)::numeric
      when 'brands' then count(distinct m.brand_id)::numeric
      when 'contacts' then count(distinct m.contact_id)::numeric
      when 'sum_hours' then coalesce(sum(m.hours),0)
      when 'sum_proposed' then coalesce(sum(m.proposed),0)
      when 'sum_confirmed' then coalesce(sum(m.confirmed),0)
      when 'avg_confirmed' then round(avg(m.confirmed),2)
      when 'avg_proposed' then round(avg(m.proposed),2)
      when 'sum_signed' then coalesce(sum(m.cash_signed),0)
      when 'sum_paid' then coalesce(sum(m.cash_paid_before_fest),0)
      when 'sum_unpaid' then coalesce(sum(m.cash_unpaid),0)
      when 'sum_risk' then coalesce(sum(m.cash_at_risk),0) end),
    (case v_agg when 'brands' then count(distinct m.brand_id) when 'contacts' then count(distinct m.contact_id) else count(*) end),
    (case when v_agg in ('brands') then (array_agg(distinct m.brand_id))[1:300] else (array_agg(distinct m.rec_id))[1:300] end)
  from m group by m.gk order by 3 desc nulls last;
end $$;

create or replace function gc.metric_query(p_ws text, p_as_of date, p_metric text, p_group_by text default 'none', p_filters jsonb default '{}'::jsonb)
returns table(group_key text, group_label text, value numeric, n bigint, numerator numeric, denominator numeric, record_ids text[])
language plpgsql stable as $$
declare v_num text; v_den text; v_scale numeric := 1; v_kind text;
begin
  if p_group_by is null then p_group_by := 'none'; end if;
  if p_group_by not in ('none','campaign','channel','channel_group','owner','industry','brand','stage','support_type','job_title','qualification_status','event_type','week','month') then
    raise exception 'unsupported group_by %', p_group_by; end if;
  select population into v_kind from gc.metric_catalog() where metric = p_metric;
  if v_kind is null then raise exception 'unknown metric %. Call list_metrics for valid names.', p_metric; end if;
  if v_kind <> 'composite' then
    return query select q.group_key, q.group_label, q.value, q.n, null::numeric, null::numeric, q.record_ids from gc._mq(p_ws, p_as_of, p_metric, p_group_by, p_filters) q;
    return;
  end if;
  if p_metric = 'brands_no_reply' then
    return query
    with a as (select * from gc._mq(p_ws,p_as_of,'brands_touched',p_group_by,p_filters)), b as (select * from gc._mq(p_ws,p_as_of,'reply_brands',p_group_by,p_filters))
    select a.group_key, a.group_label, a.value - coalesce(b.value,0), a.n, a.value, coalesce(b.value,0),
           array(select unnest(a.record_ids) except select unnest(coalesce(b.record_ids,'{}')))
    from a left join b using (group_key) order by 3 desc;
    return;
  end if;
  if p_metric = 'win_rate' then
    return query
    with c as (select * from gc._mq(p_ws,p_as_of,'confirmed_deals',p_group_by,p_filters)),
         l as (select * from gc._mq(p_ws,p_as_of,'lost_deals',p_group_by,p_filters)),
         w as (select * from gc._mq(p_ws,p_as_of,'withdrawn_deals',p_group_by,p_filters)),
         k as (select group_key from c union select group_key from l union select group_key from w)
    select k.group_key, coalesce(c.group_label,l.group_label,w.group_label), round(coalesce(c.value,0) / nullif(coalesce(c.value,0)+coalesce(l.value,0)+coalesce(w.value,0),0), 4),
           (coalesce(c.value,0)+coalesce(l.value,0)+coalesce(w.value,0))::bigint, coalesce(c.value,0), coalesce(c.value,0)+coalesce(l.value,0)+coalesce(w.value,0), c.record_ids
    from k left join c using (group_key) left join l using (group_key) left join w using (group_key) order by 3 desc nulls last;
    return;
  end if;
  case p_metric
    when 'meetings_per_100_sends' then v_num := 'meetings_held'; v_den := 'outreach_sent'; v_scale := 100;
    when 'deals_per_10_meetings' then v_num := 'confirmed_deals'; v_den := 'meetings_held'; v_scale := 10;
    when 'positive_reply_rate' then v_num := 'positive_reply_brands'; v_den := 'brands_touched';
    when 'value_per_team_hour' then v_num := 'confirmed_value'; v_den := 'team_hours';
    when 'cash_at_risk_share' then v_num := 'cash_at_risk'; v_den := 'cash_signed';
  end case;
  return query
  with a as (select * from gc._mq(p_ws,p_as_of,v_num,p_group_by,p_filters)), b as (select * from gc._mq(p_ws,p_as_of,v_den,p_group_by,p_filters))
  select b.group_key, coalesce(b.group_label, a.group_label), round(v_scale * coalesce(a.value,0) / nullif(b.value,0), 4), b.n, coalesce(a.value,0), b.value, a.record_ids
  from b left join a using (group_key) order by 3 desc nulls last;
end $$;
