// admin-ui-standard: v1
import React, { useState } from "react";
import { SourceLabel } from "../../../components/admin/brandMarks";
import { Bars, Columns, Fig, Swipe } from "./charts";
import { MEASURES, changeText, count, groupBy, percent, perCall, periodText, points, total } from "./usage";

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

function measureFig({ measure, usage, rows, pick, name, children }) {
  const t = total(rows);
  const { label, format, phrase } = MEASURES[measure];
  return (
    <Fig key={measure} name={name || label} value={format(t[measure])} note={`${phrase} ${periodText(usage.period)}${changeText(usage, measure, pick)}${unpriced(measure, t)}`}>
      <Columns points={points(usage, rows)} unit={usage.unit} measure={measure} />
      {children}
    </Fig>
  );
}

// Tokens, cost and calls of the rows `pick` keeps, one chart a swipe.
export function MeasureFigures({ usage, pick, costed, start, onMeasure }) {
  const rows = usage.rows.filter(pick);
  const keys = measuresOf(costed, rows);
  return (
    <Swipe label="Tokens, cost and calls" start={Math.max(0, keys.indexOf(start))} onIndex={onMeasure && ((i) => onMeasure(keys[i]))}>
      {keys.map((measure) => measureFig({ measure, usage, rows, pick }))}
    </Swipe>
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
      <Fig key={measure} name={`${name} by area`} value={format(t[measure])} note={`${phrase} ${when}, ${format(list[0].amount)} on ${label.get(list[0].key)}${unpriced(measure, t)}`}>
        <Bars rows={list.map((a) => ({ key: a.key, label: label.get(a.key), amount: a.amount, text: format(a.amount), onOpen: () => onOpen(a.key) }))} />
      </Fig>
    );
  };
  const rates = [...groups].map(([key, rows]) => ({ key, ...total(rows) })).filter((a) => a.calls >= 20)
    .map((a) => ({ ...a, rate: percent(a.errors, a.calls) })).sort((a, b) => b.rate - a.rate);
  return (
    <Swipe label="Usage by area">
      {["usd", "tokens", "calls"].filter((m) => measuresOf(costed, usage.rows).includes(m)).map(by)}
      {t.errors > 0 && rates.length > 1 && (
        <Fig key="errors" name="Failed calls" value={`${percent(t.errors, t.calls).toFixed(1)}%`} note={`of calls failed ${when}, most often in ${label.get(rates[0].key)}`}>
          <Bars rows={rates.map((a) => ({ key: a.key, label: label.get(a.key), amount: a.rate, text: `${a.rate.toFixed(1)}%`, onOpen: () => onOpen(a.key) }))} />
        </Fig>
      )}
    </Swipe>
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
        <Swipe label={`${label} by model`}>
          <Fig key="all" name={`${label} by model`} value={top ? shareText(top.amount, t) : format(0)} note={!top ? `${phrase} ${periodText(usage.period)}` : `of the ${label.toLowerCase()} ${measure === "calls" ? "go" : "is"} ${measure === "calls" ? "to " : ""}${catalog[top.key]?.label || top.key}`}>
            <Bars rows={[
              ...list.map((m) => ({ key: m.key, label: <ModelName catalog={catalog} id={m.key} />, amount: m.amount, text: format(m.amount), onOpen: () => onModel(m.key) })),
              ...quiet.map((m) => ({ key: m.id, label: <ModelName catalog={catalog} id={m.id} />, amount: 0, text: m.backupOnly ? "Backup" : "Not used", onOpen: () => onModel(m.id) })),
            ]} />
          </Fig>
          {list.filter((m) => m.amount > 0).slice(0, 8).map((m) => (
            <Fig key={m.key} name={<ModelName catalog={catalog} id={m.key} />} value={format(m.amount)} note={`${phrase} ${periodText(usage.period)}, ${shareText(m.amount, t)} of the total`}>
              <Columns points={points(usage, m.rows)} unit={usage.unit} measure={measure} />
              <p className="m-0 mt-3 text-14 font-semibold text-ink-secondary">Biggest lanes</p>
              <Bars rows={ranked(groupBy(m.rows, (r) => r.lane), measure).filter((l) => l.amount > 0).slice(0, 4)
                .map((l) => ({ key: l.key, label: laneName(l.key), amount: l.amount, text: format(l.amount), onOpen: () => onLane(l.key) }))} />
            </Fig>
          ))}
        </Swipe>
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
    <Swipe label="Calls, tokens and cost">
      <Fig key="calls" name="Calls" bad={failed && lane.status === "attention"} value={count(failed ? t.errors : t.calls)} note={failed ? `of ${count(t.calls)} calls failed ${when}` : `${t.calls === 1 ? "call" : "calls"} ${when}, none failed`}>
        <Columns points={points(usage, rows)} unit={usage.unit} measure="calls" />
      </Fig>
      {measuresOf(costed, rows).filter((m) => m !== "calls").map((measure) => measureFig({ measure, usage, rows, pick }))}
      {costed && t.usd > 0 && (
        <Fig key="each" name="Cost per call" value={perCall(each(rows))} note={`a call ${when}`}>
          <Bars rows={compare.map(([label, list], i) => ({ key: label, label, amount: each(list), text: perCall(each(list)), quiet: i > 0 }))} />
        </Fig>
      )}
    </Swipe>
  );
}
