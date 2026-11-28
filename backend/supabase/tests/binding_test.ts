import { bindingCheck } from "../functions/growth-center/verify.ts";
const owners = { metric: "confirmed_value", as_of: "2025-03-15", group_by: "owner", rows: [
  { group_key: "T02", group_label: "Riya Kapoor", value: 790000, n: 8 }, { group_key: "T03", group_label: "Nisha Rao", value: 460000, n: 6 }, { group_key: "T05", group_label: "Meera Iyer", value: 255000, n: 3 } ] };
const winRates = { as_of: "2025-03-15", group_by: "channel_group", rows: [
  { group: "warm", won: 12, lost: 0, withdrawn: 0, open: 3, opportunities: 15, win_rate_decided: 1, conversion_all: 0.8 },
  { group: "inbound", won: 4, lost: 0, withdrawn: 0, open: 2, opportunities: 6, win_rate_decided: 1, conversion_all: 0.6667 },
  { group: "cold", won: 1, lost: 4, withdrawn: 0, open: 25, opportunities: 30, win_rate_decided: 0.2, conversion_all: 0.0333 } ],
  totals: { won: 17, lost: 4, withdrawn: 0, open: 30, opportunities: 51, win_rate_decided: 0.8095, conversion_all: 0.3333 } };
const reply = { as_of: "2025-03-15", numerator: "reply_brands", denominator: "brands_touched", overall: { rate: 0.3919, k: 29, n: 74 },
  rows: [{ group_label: "Brand Discovery Email", numerator: 29, denominator: 74, rate: 0.3919 }], positive_reply: { overall: { rate: 0.1486, k: 11, n: 74 } } };
const sends = { metric: "outreach_sent", as_of: "2025-03-15", group_by: "campaign", rows: [{ group_label: "Brand Discovery Email", value: 168 }] };
const kpiApr = { as_of: "2025-04-20", confirmed_deals: 24, confirmed_value: 2240000 };
const kpiMar = { as_of: "2025-03-15", confirmed_deals: 17, confirmed_value: 1505000 };
const R = [owners, winRates, reply, sends];
const cases: [string, string, unknown[], boolean][] = [
  ["wrong owner", "Riya Kapoor has 6 confirmed deals worth Rs 4.6L.", R, true],
  ["wrong owner (first name)", "Riya closed Rs 4.6L so far.", R, true],
  ["right owner", "Riya Kapoor leads with 8 deals worth Rs 7.9L, then Nisha Rao with 6 deals worth Rs 4.6L.", R, false],
  ["right owners, one per sentence", "Riya Kapoor leads with 8 deals worth Rs 7.9L. Nisha Rao follows with 6 deals worth Rs 4.6L.", R, false],
  ["wrong channel (total as warm)", "Warm introductions won 17 deals.", R, false /* 17 is also an unlabelled total: lenient by design */],
  ["ambiguous count (4 is also the overall lost total)", "Warm channels lost 4 deals.", R, false],
  ["right channel", "Cold won 1 and lost 4, with 25 still open.", R, false],
  ["wrong denominator (sends)", "Brand Discovery Email gets replies on 39.2% of its 168 sends.", R, true],
  ["right denominator", "Brand Discovery Email: 39.2% of brands touched replied (29 of 74).", R, false],
  ["win rate vs all opportunities", "We win 80.95% of all opportunities.", R, true],
  ["win rate decided (correct)", "Our win rate on decided deals is 80.95% (17 won, 4 lost), with 30 still open.", R, false],
  ["wrong date (KPI snapshot)", "By 15 March we had 24 partnerships worth Rs 22.4L.", [kpiApr, kpiMar], true], ["right date (KPI snapshot)", "On 15 March we had 17 partnerships worth Rs 15.05L; by 20 April, 24 worth Rs 22.4L.", [kpiApr, kpiMar], false],
];
// date test with labelled rows
const dealsApr = { as_of: "2025-04-20", rows: [{ group_label: "Brand Leader LinkedIn", value: 0 }, { group_label: "Warm Partner Introductions", value: 9 }] };
const dealsMar = { as_of: "2025-03-15", rows: [{ group_label: "Warm Partner Introductions", value: 7 }] };
cases.push(["wrong date (labelled)", "Warm Partner Introductions had 9 deals on 15 March.", [dealsApr, dealsMar], true]);
cases.push(["right date (labelled)", "Warm Partner Introductions had 7 deals on 15 March and 9 by 20 April.", [dealsApr, dealsMar], false]);

const pipe = { as_of: "2025-03-15", rows: [{ brand_name: "Evergreen Studio", proposed_value_inr: 135000, sign_by: "2025-04-05", p_confirm: 0.2857 }] };
const kpiFest = { as_of: "2025-03-15", sim_cash_collected_before_fest: 472500, days_to_fest: 28 };
cases.push(["deadline date in record (no issue)", "Close Evergreen Studio (Rs 1,35,000) by 5 April for the cash to land in time.", [pipe], false]);
cases.push(["fest date mention (no issue)", "Rs 4.73L has been collected for before 12 April, with 28 days to go.", [kpiFest], false]);
let pass = 0;
for (const [name, ans, res, expect] of cases) {
  const issues = bindingCheck(ans, res); const ok = (issues.length > 0) === expect; if (ok) pass++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${issues.length ? issues.join(" | ") : "no issue"}`);
}
console.log(`${pass}/${cases.length}`);
