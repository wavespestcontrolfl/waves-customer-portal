// admin-ui-standard: v1
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { adminFetch } from "../../../utils/admin-fetch";
import { PhoneListLoading } from "../../../hooks/usePhoneListReturn";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import { readLastList, startLastList } from "../../../lib/adminReadCache";
import { Badge, Button, Card, SearchInput, UiSurface } from "../../../components/ui";
import useModelChanges from "../AgentModelsTab";
import { AreaFigures, MeasureFigures, ModelFigures, ModelName } from "./AgentFigures";
import LaneDetailSheet from "./LaneDetailSheet";
import { useHubParams } from "./hubParams";
import { wordsMatcher } from "./laneSearch";
import { readSearch } from "./agentSearch";
import { legsOf } from "./modelDraft";
import { MONTH, TODAY, WEEK, count, groupBy, total, usageIn } from "./usage";

// Agents → Overview. Areas: what needs a look, then usage by product area. Models: usage by the model that did the
// work, and a page per model. One search box stands in for every filter and period button (agentSearch.js). The view,
// area and model live in the URL (hubParams), so a deep link reproduces them. The numbers come from two reads:
// GET /admin/agents/control/lanes says which lanes need attention, GET /admin/agents/control/usage feeds the charts.

const WINDOW_PERIODS = { today: TODAY, "7d": WEEK, "30d": MONTH };

// Lanes and usage land together, so a lane and its chart never come from different reads. Today's hourly rows are
// read only once someone asks for today. The last numbers show at once while new ones are read; nothing here acts on them.
const OVERVIEW_KEY = "agents:overview";
function useOverviewRead(wantsToday) {
  const [read, setRead] = useState(() => readLastList(OVERVIEW_KEY, { anyWidth: true })); // { lanes, month, today }
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const requestSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = (requestSeq.current += 1);
    const keep = startLastList(OVERVIEW_KEY, { anyWidth: true });
    setLoading(true);
    setError(null);
    try {
      const [lanes, month, today] = await Promise.all([
        adminFetch("/admin/agents/control/lanes?window=7d"),
        adminFetch("/admin/agents/control/usage?window=30d"),
        wantsToday ? adminFetch("/admin/agents/control/usage?window=today") : null,
      ]);
      if (seq !== requestSeq.current) return;
      const next = { lanes: lanes.lanes, month, today };
      setRead(next);
      keep(next);
    } catch (e) {
      if (seq === requestSeq.current) setError(e?.message || "Failed to load Agents");
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [wantsToday]);
  useEffect(() => { load(); }, [load]);
  useVisiblePageRefresh(load, { intervalMs: 60_000, enabled: !loading });
  return { read, loading, error, load };
}

function ReadError({ error, loading, onRetry }) {
  if (!error) return null;
  return (
    <div className="flex items-center justify-between gap-3 text-14 text-alert-fg" role="alert">
      <span>{error}</span>
      <Button onClick={onRetry} disabled={loading}>{loading ? "Retrying…" : "Retry"}</Button>
    </div>
  );
}

function LaneRow({ lane, calls, badge, detail, onOpen }) {
  const attention = lane.status === "attention";
  return (
    <li className="border-t border-hairline border-zinc-200 first:border-t-0">
      <button
        type="button"
        // WebKit does not always focus a clicked button; the sheet gives focus back to whatever had it.
        onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); onOpen(lane.id); }}
        className="flex min-h-11 w-full cursor-pointer flex-col gap-1 border-0 bg-transparent px-4 py-3 text-left u-focus-ring"
      >
        <span className="flex w-full items-start justify-between gap-3">
          <span className="min-w-0 text-16 font-semibold text-zinc-900">{lane.name}</span>
          {badge}
        </span>
        {attention && lane.attentionReasons?.length > 0 && <span className="text-14 text-alert-fg">{lane.attentionReasons.map((r) => r.detail).join(" · ")}</span>}
        <span className="flex w-full flex-wrap items-baseline justify-between gap-x-3 text-14 text-ink-secondary">
          <span>{detail}</span>
          <span className="u-nums">{lane.ledger === "unrecordable" ? "Not counted" : calls ? `${count(calls)} ${calls === 1 ? "call" : "calls"}` : "No calls"}</span>
        </span>
      </button>
    </li>
  );
}

function LaneList({ title, lanes, row }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="m-0 text-16 font-semibold text-zinc-900">{title}</h3>
        <span className="text-14 text-ink-secondary u-nums">{lanes.length}</span>
      </div>
      {lanes.length > 0
        ? <Card className="overflow-hidden"><ul className="m-0 list-none p-0">{lanes.map(row)}</ul></Card>
        : <p className="m-0 text-14 text-ink-secondary">No lanes match.</p>}
    </section>
  );
}

// Which lanes a search keeps: every state asked for, and every other word in the lane's name, job, area or models.
const inState = {
  nobackup: (_lane, setup) => !!setup && !setup.fallback,
  unchecked: (lane) => lane.continuity === "unchecked",
  locked: (_lane, setup) => !!setup?.lock,
  idle: (lane, _setup, _changes, calls) => lane.ledger !== "unrecordable" && !calls, // in the period asked for
  changing: (_lane, setup, changes) => !!setup && changes.laneChanged(setup),
  attention: (lane) => lane.status === "attention",
};

// Every model a lane uses once the drafted changes apply: the ones that do its work and the ones that stand behind them.
// A leg skipped for being on the same model as another is dropped here as a duplicate, and comes back when a draft
// splits them.
function modelsOf(lane, setup, changes) {
  if (!setup) return { does: [lane.modelNow].filter(Boolean), behind: [lane.backup].filter(Boolean) };
  const ids = (legs) => [...new Set(legs.filter(Boolean).map(changes.effectiveLeg).filter(Boolean))];
  const does = ids([setup.primary, setup.fanout && setup.fallback, ...(setup.also || [])]);
  return { does, behind: ids([!setup.fanout && setup.fallback, setup.retry]).filter((id) => !does.includes(id)) };
}

const toTop = () => document.getElementById("admin-main")?.scrollTo?.({ top: 0, behavior: "instant" });

// Every model a lane is set to run on or fall back to: [{ id, backupOnly }].
function modelsOnLanes(lanes) {
  const does = new Set(lanes.flatMap((l) => l.does));
  const behind = new Set(lanes.flatMap((l) => l.behind).filter((id) => !does.has(id)));
  return [...[...does].map((id) => ({ id, backupOnly: false })), ...[...behind].map((id) => ({ id, backupOnly: true }))];
}

// The views below share one `ctx`: the period's usage, the lanes with their models as drafted, and how to open things.

function Lanes({ ctx, title, lanes, byArea = false, badges = true }) {
  const { usage, changes, areaName, openLane } = ctx;
  const calls = new Map([...groupBy(usage.rows, (r) => r.lane)].map(([id, rows]) => [id, total(rows).calls]));
  const badge = (lane) => {
    if (badges && lane.status === "attention") return <Badge tone="alert" className="shrink-0 whitespace-nowrap">Needs attention</Badge>;
    return lane.setup && changes.laneChanged(lane.setup) ? <Badge tone="accent" className="shrink-0 whitespace-nowrap">Changing</Badge> : null;
  };
  return (
    <LaneList title={title} lanes={lanes} row={(lane) => (
      <LaneRow key={lane.id} lane={lane} calls={calls.get(lane.id)} badge={badge(lane)} detail={byArea ? areaName(lane.area) : <ModelName catalog={changes.catalog} id={lane.runsOn} />} onOpen={openLane} />
    )} />
  );
}

function AreasHome({ ctx }) {
  const { usage, costed, lanes, areas, areaOf, go } = ctx;
  const attention = lanes.filter((l) => l.status === "attention");
  return (
    <>
      {attention.length > 0 && <Lanes ctx={ctx} title="Needs attention" lanes={attention} byArea badges={false} />}
      {usage.rows.length > 0
        ? <AreaFigures usage={usage} costed={costed} areas={areas} areaOf={areaOf} onOpen={(key) => go({ tab: "overview", area: key })} />
        : <Lanes ctx={ctx} title="Lanes" lanes={lanes} byArea />}
    </>
  );
}

function Back({ onBack }) {
  return <div><Button variant="ghost" onClick={onBack}>Back</Button></div>;
}

function ModelPage({ ctx, id }) {
  const { usage, costed, lanes, changes, go } = ctx;
  const on = lanes.filter((l) => l.does.includes(id));
  const behind = lanes.filter((l) => l.behind.includes(id));
  // Move works on what is live, so it cannot carry a lane that is only here by a change not applied yet.
  const arriving = [...on, ...behind].some((l) => l.setup && !legsOf(l.setup).some((leg) => leg.model === id));
  return (
    <>
      <Back onBack={() => go({ model: null })} />
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0 text-18 font-semibold"><ModelName catalog={changes.catalog} id={id} /></h2>
        {on.length + behind.length > 0 && <Button disabled={!changes.data || arriving} onClick={() => changes.startMove(id)}>Move</Button>}
      </div>
      {arriving && <p className="m-0 text-14 text-ink-secondary">Apply or discard your changes before moving this model.</p>}
      {usage.rows.some((r) => r.model === id) && <MeasureFigures usage={usage} costed={costed} pick={(r) => r.model === id} />}
      {on.length > 0 && <Lanes ctx={ctx} title="Lanes" lanes={on} byArea />}
      {behind.length > 0 && <Lanes ctx={ctx} title="Backup for" lanes={behind} byArea />}
    </>
  );
}

function ModelsHome({ ctx, start = "tokens", named = () => true }) {
  const { usage, costed, lanes, changes, openModel, openLane } = ctx;
  return (
    <ModelFigures usage={usage} costed={costed} pick={(r) => named(r.model)} start={start} catalog={changes.catalog} models={modelsOnLanes(lanes).filter((m) => named(m.id))}
      laneName={(id) => lanes.find((l) => l.id === id).name} onModel={openModel} onLane={openLane} />
  );
}

// "opus cost 30 days": the models those words name, else the lanes they name.
function UsageAnswer({ ctx, ask }) {
  const { usage, costed, changes: { catalog }, nameOf, laneWords, laneFits, lanes } = ctx;
  const matches = wordsMatcher(ask.words);
  const modelWords = (id) => [nameOf(id), id, catalog[id]?.provider];
  const named = (id) => matches(modelWords(id));
  // A configured model with no calls still answers for itself, never with its lanes' other models.
  if (usage.rows.some((r) => named(r.model)) || modelsOnLanes(lanes).some((m) => named(m.id))) return <ModelsHome ctx={ctx} start={ask.measure} named={named} />;
  const found = lanes.filter(laneFits);
  if (!found.length) return <p className="m-0 text-14 text-ink-secondary">Nothing matches.</p>;
  const byId = new Map(found.map((l) => [l.id, l]));
  // "sms opus cost": the calls those words fit, not everything those lanes ran.
  const fits = (r) => byId.has(r.lane) && matches([...laneWords(byId.get(r.lane)), ...modelWords(r.model)]);
  return (
    <>
      <MeasureFigures usage={usage} costed={costed} pick={fits} start={ask.measure} />
      <Lanes ctx={ctx} title="Lanes" lanes={found} />
    </>
  );
}

function View({ ctx, ask, view, area, model }) {
  const { lanes, laneFits, go } = ctx;
  if (ask.states.length || (ask.words && !ask.measure)) return <Lanes ctx={ctx} title={area?.label || "Results"} lanes={lanes.filter(laneFits)} />;
  // Charts that count one area say which.
  const counted = area && <h2 className="m-0 text-18 font-semibold text-zinc-900">{area.label}</h2>;
  // Keyed by the question, so a new one starts its charts from the measure asked for.
  if (ask.measure) return <>{counted}<UsageAnswer key={`${ask.measure} ${ask.words}`} ctx={ctx} ask={ask} /></>;
  if (view === "models" && model) return <>{counted}<ModelPage ctx={ctx} id={model} /></>;
  if (view === "models") {
    return (
      <>
        {area && <Back onBack={() => go({ area: null })} />}
        {counted}
        <ModelsHome ctx={ctx} />
      </>
    );
  }
  if (!area) return <AreasHome ctx={ctx} />;
  return (
    <>
      <Back onBack={() => go({ area: null })} />
      <Lanes ctx={ctx} title={area.label} lanes={lanes} />
    </>
  );
}

// The lanes with the models they will run on once the drafted changes apply.
function useLanes(read, changes) {
  return useMemo(() => {
    const setups = new Map((changes.data?.lanes || []).map((l) => [l.id, l]));
    return (read?.lanes || []).map((lane) => {
      const setup = setups.get(lane.id);
      const used = modelsOf(lane, setup, changes);
      return { ...lane, setup, ...used, runsOn: used.does[0] };
    });
  }, [read, changes.data, changes.effectiveLeg]);
}

// Usage of some lanes only, in the period and in the two stretches its change is measured on.
function usageOf(usage, keep) {
  const only = (rows) => rows.filter((r) => keep(r.lane));
  return { ...usage, rows: only(usage.rows), before: usage.before && { now: only(usage.before.now), prior: only(usage.before.prior) } };
}

// The period typed, else the one the open page was reached from (so it shows the numbers that were tapped, and ends
// with that page), else the link's.
function usePeriod(ask, page, windowKey) {
  const [opened, setOpened] = useState(null);
  return [ask.period || (page && opened) || WINDOW_PERIODS[windowKey], () => setOpened(ask.period)];
}

// The answer to the search and the URL, counted over one period.
function Overview({ areas, areaKey, view, model, ask, lanes, areaOf, usage, costed, changes, go, openLane }) {
  const nameOf = (id) => changes.catalog[id]?.label || id;
  const areaName = (key) => areas.find((a) => a.key === key)?.label;
  const matches = wordsMatcher(ask.words);
  const area = areas.find((a) => a.key === areaKey);
  // Inside an area every list, chart and search counts that area alone.
  const inArea = (key) => !area || key === area.key;
  const shown = usageOf(usage, (id) => inArea(areaOf.get(id)));
  const callsOf = (l) => total(shown.rows.filter((r) => r.lane === l.id)).calls;
  const laneWords = (l) => [l.name, l.describe, areaName(l.area)];
  const ctx = {
    usage: shown,
    lanes: lanes.filter((l) => inArea(l.area)),
    costed, areas, areaOf, areaName, changes, nameOf, go, openLane,
    laneWords,
    laneFits: (l) => matches([...laneWords(l), ...[...l.does, ...l.behind].map(nameOf)]) && ask.states.every((s) => inState[s](l, l.setup, changes, callsOf(l))),
    openModel: (id) => go({ tab: "models", model: id }),
  };
  return <View ctx={ctx} ask={ask} view={view} area={area} model={model} />;
}

// `areas` is null until the page knows them.
export default function AgentControlCenterTab({ areas, view = "areas" }) {
  const { area: areaKey, model, window: windowKey, set: setHubParams } = useHubParams();
  const [query, setQuery] = useState("");
  const [openLaneId, setOpenLaneId] = useState(null);
  const ask = useMemo(() => readSearch(query), [query]);
  const [period, keepPeriod] = usePeriod(ask, areaKey || model, windowKey);
  const { read, loading, error, load } = useOverviewRead(period.days === 0);
  const changes = useModelChanges();
  const lanes = useLanes(read, changes);
  const areaOf = useMemo(() => new Map(lanes.map((l) => [l.id, l.area])), [lanes]);
  const usage = useMemo(() => {
    const found = areas && read && usageIn(read, period);
    // A lane that is gone from the list has no area to count under.
    return found && usageOf(found, (id) => areaOf.has(id));
  }, [areas, read, period, areaOf]);
  const go = (patch) => { keepPeriod(); setQuery(""); setHubParams(patch); toTop(); };
  const openLane = openLaneId && lanes.find((l) => l.id === openLaneId);
  const costed = read?.month.costed;

  // One tree whatever has loaded, so the search box keeps its focus while today's hours are read.
  return (
    <UiSurface density="comfortable" className="flex flex-col gap-4 pb-6">
      <ReadError error={error || changes.error} loading={loading || changes.loading} onRetry={() => { load(); changes.load(); }} />
      <SearchInput value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search lanes, models and usage" />
      {read && !read.month.recording && <p className="m-0 text-14 text-ink-secondary">New calls are not being counted.</p>}
      {usage && <Overview {...{ areas, areaKey, view, model, ask, lanes, areaOf, usage, costed, changes, go }} openLane={setOpenLaneId} />}
      {!usage && (loading || !areas) && <PhoneListLoading>Loading…</PhoneListLoading>}
      {changes.overlays}
      {usage && openLane && <LaneDetailSheet lane={openLane} usage={usage} costed={costed} areaOf={areaOf} changes={changes} onClose={() => setOpenLaneId(null)} />}
    </UiSurface>
  );
}
