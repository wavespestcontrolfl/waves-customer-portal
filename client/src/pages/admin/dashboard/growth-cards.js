// admin-ui-standard: v1
// Two of the Overview's slider cards (owner 2026-12-24): the customers each marketing channel won, and profit after the
// owner's pay. Pure: no React, no fetches. The slide shape is in SliderCard.jsx.
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../../components/dashboard/chartPrimitives";
import { leader } from "../../../components/dashboard/slide-parts";
import { formatETDateOnly } from "../../../lib/timezone";
import { blankSlide, money, percent } from "./key-numbers";

const FEW = 5; // plan customers a channel needs before its average means anything
const plans = (channel) => channel.planCustomers || 0;
const spendOf = (channel) => channel.allInSpend ?? channel.adSpend ?? 0;
const channelRow = (channel, amount, value, color) => ({
  key: channel.sourceKey || channel.source, label: `${channel.source} (${plans(channel)})`, amount: Math.max(0, amount), value, color,
});

function channelsLeftOut(channels) {
  const count = channels.filter((c) => plans(c) > 0 && plans(c) < FEW).length;
  return count > 0 && `${count} ${count === 1 ? "channel" : "channels"} under ${FEW} customers left out`;
}

// Channels too small to judge never count as making no profit.
function profitLeader(top, channels) {
  if (top?.profitAfterCost > 0) return `${top.source} makes the most profit, ${money(top.profitAfterCost)}`;
  if (!top) return channels.some((c) => plans(c) > 0) ? "Too few customers to compare" : "No plan customers won yet";
  return `No channel with ${FEW} customers made a profit`;
}

function profitByChannel(channels) {
  const rows = channels.filter((c) => plans(c) >= FEW).sort((a, b) => b.profitAfterCost - a.profitAfterCost);
  return {
    name: "Profit", say: profitLeader(rows[0], channels), sub: "First-year profit by channel, last 90 days",
    rows: rows.map((c) => channelRow(c, c.profitAfterCost, money(c.profitAfterCost))), note: channelsLeftOut(channels),
  };
}

const dollars = (n) => `$${Number(n).toFixed(Number.isInteger(Number(n)) ? 0 : 2)}`;

// The headline is a forecast, so the money that is already in stands under it, and what the ads alone won.
function backSoFar({ backSoFar: back, adSpend, adPlanCustomers: won }) {
  const ads = adSpend > 0 && `Ads alone: ${money(adSpend)} spent, ${won > 0 ? `${won} plan ${won === 1 ? "customer" : "customers"}` : "no plan customer"}.`;
  return ["Forecast.", back != null && `${dollars(back)} so far.`, ads].filter(Boolean).join(" ");
}

function valueByChannel(channels, headline) {
  const back = headline.blendedLtv == null ? null : headline.blendedLtvCac;
  const each = (c) => c.planLifetimeValue / plans(c);
  const rows = channels.filter((c) => plans(c) >= FEW && c.planLifetimeValue != null).sort((a, b) => each(b) - each(a));
  return {
    name: "LTV", say: back == null ? "No paid customers yet" : `$1 of marketing should bring back ${dollars(back)} in a year`, sub: back == null ? "First-year profit per plan customer, last 90 days" : backSoFar(headline),
    rows: rows.map((c) => channelRow(c, each(c), money(each(c)))), note: channelsLeftOut(channels),
  };
}

// Money that won nobody leads the list: it has no cost per customer, and it is the one to see.
function costByChannel(channels, { blendedCac: cost }) {
  const wasted = channels.filter((c) => spendOf(c) > 0 && plans(c) === 0).sort((a, b) => spendOf(b) - spendOf(a));
  const paid = channels.filter((c) => c.costPerPlanCustomer != null && plans(c) >= FEW).sort((a, b) => b.costPerPlanCustomer - a.costPerPlanCustomer);
  return {
    name: "Cost", say: cost == null ? "No paid customers yet" : `It costs ${money(cost)} to win a customer`, sub: "Marketing cost per plan customer, last 90 days",
    rows: [
      ...wasted.map((c) => channelRow(c, 0, `${money(spendOf(c))} spent, none won`)),
      ...paid.map((c) => channelRow(c, c.costPerPlanCustomer, `${c.partialCost ? "At least " : ""}${money(c.costPerPlanCustomer)}`)),
    ],
    note: channelsLeftOut(channels.filter((c) => c.costPerPlanCustomer != null)),
  };
}

function newByChannel(channels) {
  const won = channels.filter((c) => plans(c) > 0).sort((a, b) => plans(b) - plans(a));
  const total = won.reduce((sum, c) => sum + plans(c), 0);
  const top = leader(won, plans);
  return {
    name: "New", say: top ? `${top.source} won the most plan customers, ${plans(top)} of ${total}` : `${total} plan ${total === 1 ? "customer" : "customers"} won`, sub: "New plan customers by channel, last 90 days",
    rows: won.map((c) => ({ ...channelRow(c, plans(c), String(plans(c))), label: c.source })),
  };
}

export function customerSlides({ capAlloc: feed }, errors) {
  if (!feed?.headline) return [blankSlide("Profit", feed, errors.capAlloc)];
  const channels = feed.channels || [];
  return [profitByChannel(channels), valueByChannel(channels, feed.headline), costByChannel(channels, feed.headline), newByChannel(channels)];
}

const SPEND_LABELS = [
  ["fieldPay", "Your field pay"], ["officePay", "Your office pay"], ["jobs", "Materials and crew"], ["office", "Office costs"], ["other", "Everything else"],
];
const monthName = (month) => formatETDateOnly(month, { month: "long", year: "numeric" });

function profitWords({ ownerProfitPct: pct, ownerPayCounted }) {
  if (!ownerPayCounted) return `${percent(pct)} before your pay`;
  return pct < 0 ? `You lost ${percent(-pct)} after your pay` : `You kept ${percent(pct)} after your pay`;
}

function costSlide({ spend, revenue, month, ownerPayCounted }) {
  const sub = `Where each $100 went, ${monthName(month)}`;
  if (!spend) return { name: "Costs", say: "Breakdown unavailable", sub };
  if (!(revenue > 0)) return { name: "Costs", say: "No revenue that month", sub };
  const row = (key, label, color) => ({ key, label, amount: Math.abs(spend[key]), value: money((spend[key] / revenue) * 100), color });
  const costs = SPEND_LABELS.filter(([key]) => spend[key] > 0).map(([key, label]) => row(key, label, CHART_BAR_SOFT)).sort((a, b) => b.amount - a.amount);
  return {
    name: "Costs", sub, say: costs.length ? `${costs[0].label} ${/costs$|and crew$/.test(costs[0].label) ? "take" : "takes"} the most` : "No costs recorded yet",
    note: !ownerPayCounted && "Your pay is not fully counted yet",
    rows: [...costs, row("profit", ownerPayCounted ? "Profit" : "Profit before your pay", spend.profit < 0 ? CHART_ALERT : CHART_BAR)],
  };
}

// A month stored without the owner's own pay overstates the profit, so the chart says how many do, and a tap says which.
function beforePay(months) {
  const count = months.filter((m) => !m.ownerPayCounted).length;
  if (count === 0) return undefined;
  if (count === months.length) return "Before your pay";
  return `${count} ${count === 1 ? "month is" : "months are"} before your pay`;
}

export function profitSlides({ buyerView }, errors) {
  const months = (buyerView?.series || []).filter((m) => m.ownerProfitPct != null);
  const latest = months.at(-1);
  if (!latest) return [blankSlide("Month", buyerView, errors.buyerView)];
  return [
    {
      name: "Month", say: profitWords(latest), tone: latest.ownerProfitPct < 0 ? "bad" : undefined, sub: `Profit by month, through ${monthName(latest.month)}`,
      line: months.map((m) => ({
        key: m.month, name: monthName(m.month), label: formatETDateOnly(m.month, { month: "narrow" }), value: percent(m.ownerProfitPct), text: percent(m.ownerProfitPct),
        sub: m.ownerPayCounted ? "after your pay" : "before your pay", amount: m.ownerProfitPct,
      })),
      note: beforePay(months),
    },
    costSlide(latest),
  ];
}
