// admin-ui-standard: v1
import React, { useState } from "react";
import { SourceLabel } from "../../../components/admin/brandMarks";
import { BarRows, ChartSlides, Exhibit, TONE } from "../../../components/dashboard/exhibits";
import { MEASURES, bucketLabel, changeText, count, groupBy, percent, perCall, periodText, points, total } from "./usage";

// The Agents chart rows. Each takes a period's usage (usage.js usageIn) and draws from its rows, so two charts of one
// thing always show the same number. Cost is left out while there is none to show.

export function ModelName({ catalog, id }) {
  const model = catalog[id];
  return <SourceLabel kind={model?.provider} className="text-zinc-900">{model?.label || id}</SourceLabel>;
}

// A cost of nothing but unpriced calls would read as free, so it is left out too.
const measuresOf = (costed, rows) => {
  const t = costed && total(rows);
  return !t || (t.unpricedCalls > 0 && t.usd === 0) ? ["tokens", "calls"] : ["tokens", "usd", "calls"];
};
const unpriced = (measure, t) => (measure === "usd" && t.unpricedCalls > 0 ? `, ${count(t.unpricedCalls)} ${t.unpricedCalls === 1 ? "call" : "calls"} not priced` : "");

// One column per day (or hour). On calls, the red foot of a column is the calls that failed.
function columnsOf(list, unit, measure) {
  const { short, format, phrase } = MEASURES[measure];
  const calls = measure === "calls";
  const failing = calls && list.some((p) => p.errors > 0);
  const few = list.length <= 7;
  const label = (p, i) => (few || i === 0 || i === list.length - 1 ? bucketLabel(p.t, unit, few) : "\u00a0");
  return list.map((p, i) => ({
    key: p.t, name: bucketLabel(p.t, unit), label: label(p, i), value: format(p[measure]), text: short(p[measure]),
    sub: calls && p.errors > 0 ? `${phrase}, ${count(p.errors)} failed` : phrase,
    bars: [{ from: 0, to: p[measure], color: failing ? TONE.soft : TONE.main, foot: calls && p.calls ? p.errors / p.calls : 0 }],
  }));
}

function measureFig({ measure, usage, rows, pick, name, children }) {
  const t = total(rows);
  const { label, format, phrase } = MEASURES[measure];
  return (
    <Exhibit key={measure} label={name || label} headline={{ figure: format(t[measure]), line: `${phrase} ${periodText(usage.period)}${changeText(usage, measure, pick)}${unpriced(measure, t)}` }}
        columns={columnsOf(points(usage, rows), usage.unit, measure)}>
      {children}
    </Exhibit>
  );
}

// Tokens, cost and calls of the rows `pick` keeps, one chart a swipe.
export function MeasureFigures({ usage, pick, costed, start, onMeasure }) {
  const rows = usage.rows.filter(pick);
  const keys = measuresOf(costed, rows);
  return (
    <ChartSlides scroll label="Tokens, cost and calls" start={Math.max(0, keys.indexOf(start))} onIndex={onMeasure && ((i) => onMeasure(keys[i]))}>
      {keys.map((measure) => measureFig({ measure, usage, rows, pick }))}
    </ChartSlides>
  );
}

const ranked = (groups, measure) => [...groups]
  .map(([key, rows]) => ({ key, rows, amount: total(rows)[measure] }))
  .sort((a, b) => b.amount - a.amount);

const shareText = (part, whole) => {
  const share = percent(part, whole);
  return share > 0 && share < 1 ? "under 1%" : `${Math.round(share)}%`;
};

// Every area by cost, tokens, calls and failures; a row opens the area.
export function AreaFigures({ usage, areas, areaOf, costed, onOpen }) {
  if (usage.rows.length === 0) return <p className="m-0 text-14 text-ink-secondary">No calls {periodText(usage.period)}.</p>;
  const groups = groupBy(usage.rows, (r) => areaOf.get(r.lane));
  const label = new Map(areas.map((a) => [a.key, a.label]));
  const t = total(usage.rows);
  const when = periodText(usage.period);
  const by = (measure) => {
    const { label: name, format, phrase } = MEASURES[measure];
    const list = ranked(groups, measure);
    return (
      <Exhibit key={measure} label={`${name} by area`} headline={{ figure: format(t[measure]), line: `${phrase} ${when}, ${format(list[0].amount)} on ${label.get(list[0].key)}${unpriced(measure, t)}` }}>
        <BarRows rows={list.map((a) => ({ key: a.key, label: label.get(a.key), amount: a.amount, value: format(a.amount), onOpen: () => onOpen(a.key) }))} />
      </Exhibit>
    );
  };
  const rates = [...groups].map(([key, rows]) => ({ key, ...total(rows) })).filter((a) => a.calls >= 20)
    .map((a) => ({ ...a, rate: percent(a.errors, a.calls) })).sort((a, b) => b.rate - a.rate);
  return (
    <ChartSlides scroll label="Usage by area">
      {["usd", "tokens", "calls"].filter((m) => measuresOf(costed, usage.rows).includes(m)).map(by)}
      {t.errors > 0 && rates.length > 1 && (
        <Exhibit key="errors" label="Failed calls" headline={{ figure: `${percent(t.errors, t.calls).toFixed(1)}%`, line: `of calls failed ${when}, most often in ${label.get(rates[0].key)}` }}>
          <BarRows rows={rates.map((a) => ({ key: a.key, label: label.get(a.key), amount: a.rate, value: `${a.rate.toFixed(1)}%`, onOpen: () => onOpen(a.key) }))} />
        </Exhibit>
      )}
    </ChartSlides>
  );
}

// Two rows of charts. The top one is the whole of `pick`, a measure a swipe; the second follows that measure: every
// model ranked, then the biggest eight one at a time with the lanes that used them most.
export function ModelFigures({ usage, pick, costed, start, catalog, models, laneName, onModel, onLane }) {
  const rows = usage.rows.filter(pick);
  const [measure, setMeasure] = useState(measuresOf(costed, rows).includes(start) ? start : "tokens");
  const { label, format, phrase } = MEASURES[measure];
  const t = total(rows)[measure];
  const list = ranked(groupBy(rows, (r) => r.model), measure);
  const used = new Set(list.map((m) => m.key));
  const quiet = models.filter((m) => !used.has(m.id));
  const [top] = list;
  return (
    <>
      <MeasureFigures usage={usage} pick={pick} costed={costed} start={measure} onMeasure={setMeasure} />
      {list.length + quiet.length > 0 && (
        <ChartSlides scroll label={`${label} by model`}>
          <Exhibit key="all" label={`${label} by model`} headline={{ figure: top ? shareText(top.amount, t) : format(0), line: !top ? `${phrase} ${periodText(usage.period)}` : `of the ${label.toLowerCase()} ${measure === "calls" ? "go" : "is"} ${measure === "calls" ? "to " : ""}${catalog[top.key]?.label || top.key}` }}>
            <BarRows rows={[
              ...list.map((m) => ({ key: m.key, label: <ModelName catalog={catalog} id={m.key} />, amount: m.amount, value: format(m.amount), onOpen: () => onModel(m.key) })),
              ...quiet.map((m) => ({ key: m.id, label: <ModelName catalog={catalog} id={m.id} />, amount: 0, value: m.backupOnly ? "Backup" : "Not used", onOpen: () => onModel(m.id) })),
            ]} />
          </Exhibit>
          {list.filter((m) => m.amount > 0).slice(0, 8).map((m) => (
            <Exhibit key={m.key} label={<ModelName catalog={catalog} id={m.key} />} headline={{ figure: format(m.amount), line: `${phrase} ${periodText(usage.period)}, ${shareText(m.amount, t)} of the total` }}
        columns={columnsOf(points(usage, m.rows), usage.unit, measure)}>
              <p className="m-0 mt-3 text-14 font-semibold text-ink-secondary">Biggest lanes</p>
              <BarRows rows={ranked(groupBy(m.rows, (r) => r.lane), measure).filter((l) => l.amount > 0).slice(0, 4)
                .map((l) => ({ key: l.key, label: laneName(l.key), amount: l.amount, value: format(l.amount), onOpen: () => onLane(l.key) }))} />
            </Exhibit>
          ))}
        </ChartSlides>
      )}
    </>
  );
}

// One lane: its calls with the failed ones in red, tokens, cost, and what one call costs beside its area and all lanes.
export function LaneFigures({ usage, lane, areaOf, costed }) {
  const pick = (r) => r.lane === lane.id;
  const rows = usage.rows.filter(pick);
  const t = total(rows);
  const when = periodText(usage.period);
  if (!t.calls) return <p className="m-0 text-14 text-ink-secondary">No calls {when}.</p>;
  const each = (list) => { const s = total(list); return s.calls ? s.usd / s.calls : 0; };
  const failed = t.errors > 0;
  const compare = [["This lane", rows], ["Its area", usage.rows.filter((r) => areaOf.get(r.lane) === lane.area)], ["All lanes", usage.rows]];
  return (
    <ChartSlides scroll label="Calls, tokens and cost">
      <Exhibit key="calls" label="Calls" headline={{ figure: count(failed ? t.errors : t.calls), line: failed ? `of ${count(t.calls)} calls failed ${when}` : `${t.calls === 1 ? "call" : "calls"} ${when}, none failed`, bad: failed && lane.status === "attention" }}
        columns={columnsOf(points(usage, rows), usage.unit, "calls")}>
      </Exhibit>
      {measuresOf(costed, rows).filter((m) => m !== "calls").map((measure) => measureFig({ measure, usage, rows, pick }))}
      {costed && t.usd > 0 && (
        <Exhibit key="each" label="Cost per call" headline={{ figure: perCall(each(rows)), line: `a call ${when}` }}>
          <BarRows rows={compare.map(([label, list], i) => ({ key: label, label, amount: each(list), value: perCall(each(list)), color: i > 0 ? TONE.soft : TONE.main }))} />
        </Exhibit>
      )}
    </ChartSlides>
  );
}
