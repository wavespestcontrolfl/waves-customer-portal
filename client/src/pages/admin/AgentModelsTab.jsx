// admin-ui-standard: v1
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Card, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, SearchInput, UiSurface } from "../../components/ui";
import StatusStrip from "./agents/StatusStrip";
import { adminFetch } from "../../utils/admin-fetch";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { useHubParams } from "./agents/hubParams";
import LaneModelCard from "./agents/LaneModelCard";
import { wordsMatcher } from "./agents/laneSearch";
import MigrationSetDialog from "./agents/MigrationSetDialog";
import PickModelDialog from "./agents/PickModelDialog";
import { UNPIN, computeChanges, destinationLabel, discoveredEntry, sourceLabel, effectiveLegFor, envBlockOf, envForLeg as envForLegIn, holdsFor, legsOf, modelLabel, movesOnEnv, selectorDraftFor, selectorUnpinnedModel } from "./agents/modelDraft";

// Agents → Models: one row per AI lane, grouped by product area (the area
// strip in the hub header filters them; search and the chips narrow them),
// each with the model it runs on now and its backup. What the lane does and
// what would catch a regression after a switch (continuity) open under the
// row. Data comes resolved from the server
// (GET /admin/agents/models → server/services/model-switchboard.js).
//
// Honest about today's mechanism: every registry selector is a module-load
// const, so a switch IS a Railway env change followed by the restart Railway
// does on save. The tab never writes; it composes the exact env lines and
// shows the blast radius before the owner pastes them. Env vocabulary appears
// only inside the review dialog's copy block — never on a row.
//
// Picking is search-first (agents/PickModelDialog.jsx); every pick is probed
// against the provider before it is drafted. A whole-model move goes through
// the migration set (agents/MigrationSetDialog.jsx), never a bulk mutation.

const FILTERS = [
  { key: "all", label: "All" },
  { key: "changed", label: "Changing" },
  { key: "nobackup", label: "No backup" },
  { key: "unchecked", label: "Unchecked" },
  { key: "locked", label: "Locked" },
];

export default function AgentModelsTab() {
  const { area, lane: laneParam, set: setHubParams } = useHubParams();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  // Draft = what the owner has picked but not yet copied out. Keyed by the
  // env var the change would set, so a selector and a lane pin never collide.
  const [draft, setDraft] = useState({});
  const [review, setReview] = useState(false);
  const [copied, setCopied] = useState(false);
  const [openLanes, setOpenLanes] = useState({});
  // Models found through live search, merged into the catalog for labels.
  const [discovered, setDiscovered] = useState({});
  // Picker dialog target: { envs, accepts, title, subtitle, current, canUnpin, unpinLabel }.
  const [find, setFind] = useState(null);
  const [migrating, setMigrating] = useState(false);
  // env → model label for drafts whose provider check could not run here
  // (no key on this server). Per env: cleared only when THAT draft is
  // replaced or discarded, so an earlier unverified line keeps its warning.
  const [unverified, setUnverified] = useState({});
  const loadSeq = useRef(0);

  const load = useCallback(async ({ background = false } = {}) => {
    const seq = ++loadSeq.current;
    if (!background) {
      setLoading(true);
      setError(null);
    }
    try {
      const next = await adminFetch("/admin/agents/models");
      if (seq === loadSeq.current) {
        setData(next);
        setError(null);
      }
    } catch (e) {
      if (seq === loadSeq.current) setError(e?.message || "Failed to load the model registry");
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    return () => { loadSeq.current += 1; };
  }, [load]);

  useVisiblePageRefresh(() => load({ background: true }), {
    intervalMs: 60_000,
    enabled: !loading && Object.keys(draft).length === 0 && !find && !review && !migrating,
  });

  const catalog = useMemo(() => ({ ...(data?.models || {}), ...discovered }), [data, discovered]);
  const selectorByKey = useMemo(() => Object.fromEntries((data?.selectors || []).map((s) => [s.key, s])), [data]);
  const selectorDraft = useMemo(() => selectorDraftFor(selectorByKey, draft), [selectorByKey, draft]);
  const effectiveLeg = useMemo(() => effectiveLegFor(draft, selectorDraft), [draft, selectorDraft]);
  const envForLeg = useCallback((leg) => envForLegIn(leg, selectorByKey), [selectorByKey]);
  const laneChanged = useCallback((lane) => legsOf(lane).some((leg) => effectiveLeg(leg) !== leg.model), [effectiveLeg]);
  const siblingsOf = (lane, leg) => {
    if (leg.pinEnv || !leg.selector) return [];
    return data.lanes.filter((l) => l.id !== lane.id && movesOnEnv(l) && legsOf(l).some((g) => g.selector === leg.selector && !g.pinned)).map((l) => l.name);
  };

  const changes = useMemo(() => computeChanges({ data, draft, selectorDraft }), [data, draft, selectorDraft]);
  const envBlock = envBlockOf(changes, catalog);
  const restartCount = changes.filter((c) => c.restart && !c.hold).length;
  const affectedLanes = data ? data.lanes.filter(laneChanged).length : 0;
  const uncheckedMoving = data ? data.lanes.filter((l) => laneChanged(l) && l.continuity === "unchecked").length : 0;
  // Moving lanes with nothing to degrade to: a model that passes the probe can
  // still reject the lane's request shape, and these fail rather than fall back.
  // A moving lane is covered only by a backup that is NOT itself moving: when
  // the drafted model is the backup, a bad id there means the lane fails the
  // moment the primary does.
  const noBackupMoving = data ? data.lanes.filter((l) => laneChanged(l) && (!l.fallback || effectiveLeg(l.fallback) !== l.fallback.model)).map((l) => l.name) : [];

  // Inbound-content lanes that still fold instructions into the Gemini user
  // turn (either direct-fetch callers or shared-adapter callers that omit
  // `system`). Suppress the warning only when the server explicitly reports
  // `geminiFoldsSystem === false` so mixed-version rollouts or rollbacks
  // keep the warning visible.
  const geminiInboundLanes = useMemo(() => {
    if (!data) return [];
    return data.lanes
      .filter((l) => l.inbound && l.geminiFoldsSystem !== false && laneChanged(l))
      .filter((l) => legsOf(l).some((leg) => { const id = effectiveLeg(leg); return id && id !== leg.model && catalog[id]?.provider === "gemini"; }))
      .map((l) => l.name);
  }, [data, laneChanged, effectiveLeg, catalog]);

  const invalidateRead = () => {
    loadSeq.current += 1;
    setLoading(false);
  };

  const setDraftValue = (env, value, unverifiedLabel = null) => {
    invalidateRead();
    setDraft((prev) => {
      const next = { ...prev };
      if (value) next[env] = value;
      else delete next[env];
      return next;
    });
    setUnverified((prev) => {
      const next = { ...prev };
      if (value && unverifiedLabel) next[env] = unverifiedLabel;
      else delete next[env];
      return next;
    });
  };
  const unverifiedDrafts = Object.entries(unverified).filter(([env]) => draft[env]).map(([env, label]) => `${label} (${env})`).join(", ");
  // Discarding a selector draft also drops the holds it generated (a locked
  // follower pinned at its current model), so a hold never outlives the
  // change it was meant to accompany — the locked card has no discard of its own.
  const discardEnv = (env) => {
    setDraftValue(env, "");
    const selector = (data?.selectors || []).find((s) => s.env === env);
    if (!selector) return;
    for (const [pinEnv, current] of Object.entries(holdsFor(data, selector.key))) {
      if (draft[pinEnv] === current) setDraftValue(pinEnv, "");
    }
  };
  const discardAll = () => {
    setDraft({});
    setUnverified({});
  };

  // Open the picker for a leg. The dialog probes the pick before it lands.
  const openPicker = (lane, leg, which) => {
    const env = envForLeg(leg);
    if (!env) return;
    invalidateRead();
    const siblings = siblingsOf(lane, leg);
    // Unpin = delete the env var. For a lane pin that returns the leg to its
    // selector / code default; for a leg on an OVERRIDDEN selector it returns
    // the whole selector to the registry default (every follower moves).
    const selector = !leg.pinEnv && leg.selector ? selectorByKey[leg.selector] : null;
    const selectorUnpin = selector?.overridden ? selectorUnpinnedModel(selector, selectorByKey) : null;
    // Unpin deletes THIS lane's own env var, so it is offered whenever that var
    // is set — including a value the server rejected (`pinned` is false then) —
    // and not when only a lower env in the chain pins the leg (`pinned` true).
    const ownPinSet = leg.setEnv !== undefined ? !!leg.setEnv : !!leg.pinned;
    setFind({
      envs: [env],
      accepts: leg.accepts,
      current: leg.model,
      title: which === "primary" ? lane.name : `${lane.name} · ${which}`,
      subtitle: siblings.length
        ? `This lane shares its model with ${siblings.length} other${siblings.length === 1 ? "" : "s"}. A change moves all of them.`
        : lane.describe,
      canUnpin: ownPinSet || !!selectorUnpin,
      unpinLabel: ownPinSet
        ? `Unpin · follow ${leg.chain?.slice(1).find((link) => link.accepted)?.env || leg.selector || "code default"} (${modelLabel(catalog, leg.unpinnedModel)})`
        : selectorUnpin
          ? `Remove the ${leg.selector} override · back to ${selector.derivesFrom ? `following ${selector.derivesFrom}` : "the registry default"} (${modelLabel(catalog, selectorUnpin)})`
          : null,
    });
  };

  // ?lane=<id> (a lane's "Change model" link): show that lane, open its picker once, drop the param.
  useEffect(() => {
    if (!laneParam || !data) return;
    const lane = data.lanes.find((l) => l.id === laneParam);
    setHubParams({ lane: null });
    document.getElementById(`lane-model-${laneParam}`)?.scrollIntoView?.({ block: "center" });
    if (lane && !lane.lock && envForLeg(lane.primary)) openPicker(lane, lane.primary, "primary");
  }, [laneParam, data]);

  const onFound = (envs, model) => {
    if (model.id !== UNPIN) {
      setDiscovered((prev) => ({ ...prev, [model.id]: discoveredEntry(model, prev[model.id] || catalog[model.id], model.cap || find?.accepts?.cap) }));
    }
    envs.forEach((env) => setDraftValue(env, model.id, model.unverified ? model.label || model.id : null));
    // A locked lane that follows a drafted selector through its own unset env
    // is held where it is (the hold is a pin line in the env block).
    for (const env of envs) {
      const selector = (data?.selectors || []).find((s) => s.env === env);
      if (!selector) continue;
      for (const [pinEnv, current] of Object.entries(holdsFor(data, selector.key))) setDraftValue(pinEnv, current);
    }
    setFind(null);
  };

  const copyEnv = async () => {
    try {
      await navigator.clipboard.writeText(envBlock);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // clipboard blocked — the block is still on screen to select manually
    }
  };

  const areaKnown = !!data?.areas?.some((a) => a.key === area);
  const visibleLanes = useMemo(() => {
    if (!data) return [];
    const areaLabels = Object.fromEntries(data.areas.map((a) => [a.key, a.label]));
    const matches = wordsMatcher(query);
    return data.lanes.filter((l) => {
      if (areaKnown && l.area !== area) return false;
      if (!matches([l.name, l.describe, areaLabels[l.area], ...legsOf(l).map((leg) => modelLabel(catalog, effectiveLeg(leg)))])) return false;
      if (filter === "changed") return laneChanged(l);
      if (filter === "nobackup") return !l.fallback;
      if (filter === "unchecked") return l.continuity === "unchecked";
      if (filter === "locked") return !!l.lock;
      return true;
    });
  }, [data, area, areaKnown, filter, laneChanged, query, catalog, effectiveLeg]);

  if (loading && !data) {
    return (
      <Card className="p-5 text-14 text-ink-secondary" role="status">
        Loading…
      </Card>
    );
  }
  // A failed load must leave a way back: Retry here, and when a refresh fails
  // the data already on screen stays usable under the notice.
  const errorNotice = error && (
    <Card className="flex flex-wrap items-center justify-between gap-3 p-4 text-14 text-alert-fg" role="alert">
      <span>{error}</span>
      <Button size="sm" onClick={load} disabled={loading}>
        {loading ? "Retrying…" : "Retry"}
      </Button>
    </Card>
  );
  if (!data) return errorNotice || null;

  const toggle = (setter, key) => setter((prev) => ({ ...prev, [key]: !prev[key] }));
  const areas = areaKnown ? data.areas.filter((a) => a.key === area) : data.areas;

  return (
    <UiSurface density="comfortable" className="flex flex-col gap-4 px-3 pb-6 md:px-0">
      {errorNotice}
      <div className="flex md:justify-end">
        <Button onClick={() => { invalidateRead(); setMigrating(true); }} className="w-full md:w-auto">
          Move a model…
        </Button>
      </div>
      {unverifiedDrafts.length > 0 && (
        <div className="text-14 text-alert-fg" role="alert">
          Drafted UNVERIFIED — the provider check could not run on this server: {unverifiedDrafts}. Confirm each id is enabled for the prod account before applying.
        </div>
      )}

      <section aria-labelledby="models-lanes-heading" className="flex flex-col gap-3">
        <h2 id="models-lanes-heading" className="sr-only">
          Lanes
        </h2>
        <SearchInput value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search lanes" />
        <StatusStrip value={filter} onChange={setFilter} chips={FILTERS} label="Lane filter" alertKeys={[]} />
        {areas.map((a) => {
          const lanes = visibleLanes.filter((l) => l.area === a.key);
          if (!lanes.length) return null;
          return (
            <section key={a.key} aria-labelledby={`models-area-${a.key}`} className="flex flex-col gap-2">
              <div className="flex items-baseline gap-2">
                <h3 id={`models-area-${a.key}`} className="m-0 text-16 font-semibold text-zinc-900">
                  {a.label}
                </h3>
                <span className="text-14 text-ink-secondary u-nums">{lanes.length}</span>
              </div>
              <Card className="overflow-hidden">
                <ul className="m-0 list-none p-0">
                  {lanes.map((l) => (
                    <LaneModelCard
                      key={l.id}
                      lane={l}
                      catalog={catalog}
                      draft={draft}
                      changed={laneChanged(l)}
                      effectiveLeg={effectiveLeg}
                      envForLeg={envForLeg}
                      open={!!openLanes[l.id]}
                      onToggle={() => toggle(setOpenLanes, l.id)}
                      onPick={openPicker}
                      onDiscard={discardEnv}
                    />
                  ))}
                </ul>
              </Card>
            </section>
          );
        })}
        {visibleLanes.length === 0 && (
          <Card className="p-5 text-14 text-ink-secondary">No lanes match this filter.</Card>
        )}
      </section>

      {/* Pending changes bar, sticky inside the content column. bottom-0 pins
          it above .admin-main's bottom padding (MAIN_PADDING in
          AdminLayoutV2.jsx) and list rows showed through that strip, so the
          offsets drop it into the padding: to the window edge on desktop, onto
          the tab bar on a phone (the tab bar holds the safe area there).
          AgentModelsTab.test.jsx keeps them in step with MAIN_PADDING. */}
      {changes.length > 0 && (
        <div className="sticky bottom-[-16px] z-30 -mx-1 border-t border-hairline border-zinc-200 bg-white px-4 py-3 md:bottom-[-24px] md:pb-[max(12px,env(safe-area-inset-bottom,0px))]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-14 text-zinc-900">
              <span className="font-medium u-nums">{affectedLanes}</span> lane{affectedLanes === 1 ? "" : "s"} move
              {restartCount > 0 ? " after restart" : ""}
              {uncheckedMoving > 0 ? ` · ${uncheckedMoving} unchecked` : ""}
            </span>
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" onClick={discardAll}>
                Discard
              </Button>
              <Button size="sm" onClick={() => setReview(true)}>
                Review changes
              </Button>
            </div>
          </div>
        </div>
      )}

      <Dialog open={review} onClose={() => setReview(false)} size="md">
        <DialogHeader>
          <DialogTitle>Apply these changes</DialogTitle>
          <p className="m-0 mt-1 text-14 text-ink-secondary">
            Paste into Railway → portal service → Variables. Railway restarts the service on save; every lane below picks up its
            new model then.
            {noBackupMoving.length === 0
              ? " Every moving lane keeps its backup, so a bad model id degrades to the backup instead of failing."
              : ""}
          </p>
          {unverifiedDrafts.length > 0 && (
            <div className="mt-2 text-14 text-alert-fg" role="alert">
              Unverified on this server: {unverifiedDrafts}.
            </div>
          )}
          {noBackupMoving.length > 0 && (
            <div className="mt-2 text-14 text-alert-fg" role="alert">
              No backup for {noBackupMoving.join(", ")}: if the new model rejects this lane's requests, the lane fails instead of degrading.
            </div>
          )}
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {changes.map((c) => (
              <li key={c.env} className="flex flex-col gap-0.5 text-14">
                <span className="text-zinc-900">
                  <span className="font-medium">{c.label}</span>: {c.hold ? `stays ${modelLabel(catalog, c.from)}` : `${sourceLabel(c, catalog)} → ${destinationLabel(c, catalog)}`}
                  {c.unpin ? " · delete the variable" : ""}
                  {c.destinations?.length > 1 ? " · differs by lane" : ""}
                  {c.lanes > 1 ? ` · ${c.lanes} lanes` : ""}
                  {c.restart ? "" : " · next request"}
                </span>
                {c.laneNames?.length > 1 && <span className="text-14 text-ink-secondary">{c.laneNames.join(" · ")}</span>}
                {c.uncheckedLanes > 0 && (
                  <span className="text-14 text-alert-fg">
                    {c.uncheckedLanes} of these lanes {c.uncheckedLanes === 1 ? "is" : "are"} unchecked: nothing will catch a regression except you.
                  </span>
                )}
                {c.lockedLanes?.length > 0 && (
                  <span className="text-14 text-alert-fg">Also moves locked lanes that follow this selector by design: {c.lockedLanes.join(", ")}.</span>
                )}
              </li>
            ))}
          </ul>
          {geminiInboundLanes.length > 0 && (
            <div className="text-14 text-alert-fg" role="alert">
              Moves customer text onto Gemini for {geminiInboundLanes.join(", ")}. These lanes send our instructions and that text as
              one message. A crafted message could then override our instructions.
            </div>
          )}
          <pre className="m-0 overflow-x-auto rounded-sm border-hairline border-zinc-200 bg-zinc-50 p-3 text-14 text-zinc-900 u-nums">{envBlock}</pre>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setReview(false)}>
            Close
          </Button>
          <Button onClick={copyEnv}>{copied ? "Copied" : "Copy env lines"}</Button>
        </DialogFooter>
      </Dialog>

      {find && <PickModelDialog target={find} catalog={catalog} onClose={() => setFind(null)} onPick={(model) => onFound(find.envs, model)} />}
      {migrating && <MigrationSetDialog data={data} catalog={catalog} onClose={() => setMigrating(false)} onDraft={(envs, model) => onFound(envs, model)} />}
    </UiSurface>
  );
}
