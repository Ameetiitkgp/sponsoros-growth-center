-- Golden-number regression check. Every row must return pass = true.
-- Uses a fresh, untouched workspace id so no reviewer edits can affect it.
with d(asof, q, n, v, cash) as (values
  ('2025-02-28'::date, 39, 8, 700000, null::bigint),
  ('2025-03-15', 55, 17, 1505000, 1325000),
  ('2025-03-19', null, 20, 1740000, null),
  ('2025-03-20', null, 19, 1660000, null),
  ('2025-03-31', 60, 23, 2090000, null),
  ('2025-04-20', 60, 24, 2240000, 2000000))
select d.asof::text check_date, 'qualified / deals / value / cash-type' what,
  concat_ws(' / ', k->>'qualified_brands', k->>'confirmed_deals', k->>'confirmed_value', k->>'cash_type_value') got,
  (d.q is null or (k->>'qualified_brands')::int = d.q) and (k->>'confirmed_deals')::int = d.n
    and (k->>'confirmed_value')::bigint = d.v and (d.cash is null or (k->>'cash_type_value')::bigint = d.cash) pass
from d, lateral (select gc.kpis('audit-golden-0001', d.asof) k) x
union all
select '2025-03-15', 'open / open value / positive-reply brands / meetings / sends',
  concat_ws(' / ', k->>'open_opportunities', k->>'open_value', k->>'positive_reply_brands', k->>'meetings_held', k->>'outreach_sent'),
  (k->>'open_opportunities')::int = 30 and (k->>'open_value')::bigint = 1890000 and (k->>'positive_reply_brands')::int = 65
    and (k->>'meetings_held')::int = 53 and (k->>'outreach_sent')::int = 243
from (select gc.kpis('audit-golden-0001', '2025-03-15') k) y
union all
select '-', 'interactions unique / raw',
  (select count(*) from gc.interactions)::text || ' / ' || (select count(*) from src.sponsor_interactions)::text,
  (select count(*) from gc.interactions) = 950 and (select count(*) from src.sponsor_interactions) = 953;
