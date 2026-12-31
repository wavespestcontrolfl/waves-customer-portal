// admin-ui-standard: v1
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, UiSurface } from "../../components/ui";
import { adminFetch } from "../../utils/admin-fetch";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { useHubParams } from "./agents/hubParams";
import MigrationSetDialog from "./agents/MigrationSetDialog";
import PickModelDialog from "./agents/PickModelDialog";
import { UNPIN, computeChanges, destinationLabel, discoveredEntry, sourceLabel, effectiveLegFor, envBlockOf, envForLeg as envForLegIn, holdsFor, legsOf, modelLabel, movesOnEnv, selectorDraftFor, selectorUnpinnedModel, withSharedDeletes } from "./agents/modelDraft";

// Changing which model a lane runs on: the draft, its dialogs and the pending
// bar, as one hook the Agents overview uses on every view. Data comes resolved
// from the server (GET /admin/agents/models → server/services/model-switchboard.js).
//
// Honest about today's mechanism: every registry selector is a module-load
// const, so a switch IS a Railway env change followed by the restart Railway
// does on save. This never writes; it composes the exact env lines and
// shows the blast radius before the owner pastes them. Env vocabulary appears
// only inside the review dialog's copy block.
//
// Picking is search-first (agents/PickModelDialog.jsx); every pick is probed
// against the provider before it is drafted. A whole-model move goes through
// the migration set (agents/MigrationSetDialog.jsx), never a bulk mutation.

// Pending changes bar, sticky inside the content column. bottom-0 pins
// it above .admin-main's bottom padding (MAIN_PADDING in
// AdminLayoutV2.jsx) and list rows showed through that strip, so the
// offsets drop it into the padding: to the window edge on desktop, onto
// the tab bar on a phone (the tab bar holds the safe area there).
// AgentModelsTab.test.jsx keeps them in step with MAIN_PADDING.
function PendingBar({ data, changes, laneChanged, onDiscard, onReview }) {
  const restartCount = changes.filter((c) => c.restart && !c.hold).length;
  const affectedLanes = data.lanes.filter(laneChanged).length;
  const uncheckedMoving = data.lanes.filter((l) => laneChanged(l) && l.continuity === "unchecked").length;
  return (
    <div className="sticky bottom-[-16px] z-30 -mx-1 border-t border-hairline border-zinc-200 bg-white px-4 py-3 md:bottom-[-24px] md:pb-[max(12px,env(safe-area-inset-bottom,0px))]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-14 text-zinc-900">
          <span className="font-medium u-nums">{affectedLanes}</span> lane{affectedLanes === 1 ? "" : "s"} move
          {restartCount > 0 ? " after restart" : ""}
          {uncheckedMoving > 0 ? ` · ${uncheckedMoving} unchecked` : ""}
        </span>
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" onClick={onDiscard}>
            Discard
          </Button>
          <Button size="sm" onClick={onReview}>
            Review changes
          </Button>
        </div>
      </div>
    </div>
  );
}

// What moves, what could go wrong, and the exact lines to paste.
function ReviewDialog({ data, catalog, changes, laneChanged, effectiveLeg, unverifiedDrafts, onClose }) {
  const [copied, setCopied] = useState(false);
  const envBlock = envBlockOf(changes, catalog);
  // Moving lanes with nothing to degrade to: a model that passes the probe can
  // still reject the lane's request shape, and these fail rather than fall back.
  // A moving lane is covered only by a backup that is NOT itself moving: when
  // the drafted model is the backup, a bad id there means the lane fails the
  // moment the primary does.
  const noBackupMoving = data.lanes.filter((l) => laneChanged(l) && (!l.fallback || effectiveLeg(l.fallback) !== l.fallback.model)).map((l) => l.name);

  // Inbound-content lanes that still fold instructions into the Gemini user
  // turn (either direct-fetch callers or shared-adapter callers that omit
  // `system`). Suppress the warning only when the server explicitly reports
  // `geminiFoldsSystem === false` so mixed-version rollouts or rollbacks
  // keep the warning visible.
  const geminiInboundLanes = data.lanes
    .filter((l) => l.inbound && l.geminiFoldsSystem !== false && laneChanged(l))
    .filter((l) => legsOf(l).some((leg) => { const id = effectiveLeg(leg); return id && id !== leg.model && catalog[id]?.provider === "gemini"; }))
    .map((l) => l.name);

  const copyEnv = async () => {
    try {
      await navigator.clipboard.writeText(envBlock);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // clipboard blocked — the block is still on screen to select manually
    }
  };

  return (
    <Dialog open onClose={onClose} size="md">
      <DialogHeader onClose={onClose}>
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
                <span className="text-14 text-alert-fg">Also moves locked lanes that follow this setting by design: {c.lockedLanes.join(", ")}.</span>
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
        <Button onClick={copyEnv}>{copied ? "Copied" : "Copy env lines"}</Button>
      </DialogFooter>
    </Dialog>
  );
}

// The registry read. `invalidate` drops an answer still on its way, so it cannot land under a draft.
function useRegistry() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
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

  const invalidate = () => {
    loadSeq.current += 1;
    setLoading(false);
  };
  return { data, loading, error, load, invalidate };
}

// Draft = what the owner has picked but not yet copied out. Keyed by the
// env var the change would set, so a selector and a lane pin never collide.
function useDraft(data, invalidate) {
  const [draft, setDraft] = useState({});
  // env → model label for drafts whose provider check could not run here
  // (no key on this server). Per env: cleared only when THAT draft is
  // replaced or discarded, so an earlier unverified line keeps its warning.
  const [unverified, setUnverified] = useState({});
  const selectorByKey = useMemo(() => Object.fromEntries((data?.selectors || []).map((s) => [s.key, s])), [data]);
  // What the draft really does once applied: deleting a shared variable unpins every lane set through it.
  const applied = useMemo(() => withSharedDeletes(data, draft), [data, draft]);
  const selectorDraft = useMemo(() => selectorDraftFor(selectorByKey, applied), [selectorByKey, applied]);
  const effectiveLeg = useMemo(() => effectiveLegFor(applied, selectorDraft), [applied, selectorDraft]);
  const laneChanged = useCallback((lane) => legsOf(lane).some((leg) => effectiveLeg(leg) !== leg.model), [effectiveLeg]);
  const changes = useMemo(() => computeChanges({ data, draft: applied, selectorDraft }), [data, applied, selectorDraft]);
  const unverifiedDrafts = Object.entries(unverified).filter(([env]) => draft[env]).map(([env, label]) => `${label} (${env})`).join(", ");

  const setDraftValue = (env, value, unverifiedLabel = null) => {
    invalidate();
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
  // The pins that keep locked followers of this selector where they are.
  const holdsOf = (env) => {
    const selector = (data?.selectors || []).find((s) => s.env === env);
    return selector ? Object.entries(holdsFor(data, selector.key)) : [];
  };
  // Discarding a selector draft also drops the holds it generated (a locked
  // follower pinned at its current model), so a hold never outlives the
  // change it was meant to accompany — the locked card has no discard of its own.
  const discardEnv = (env) => {
    setDraftValue(env, "");
    for (const [pinEnv, current] of holdsOf(env)) {
      if (draft[pinEnv] === current) setDraftValue(pinEnv, "");
    }
  };
  const discardAll = () => {
    setDraft({});
    setUnverified({});
  };
  return { draft, changes, laneChanged, effectiveLeg, selectorByKey, unverifiedDrafts, setDraftValue, holdsOf, discardEnv, discardAll };
}

// What removing this leg's env var would go back to, in words; null when there is nothing to remove.
function unpinLabelFor(leg, selectorByKey, catalog) {
  // Unpin deletes THIS lane's own env var, so it is offered whenever that var
  // is set — including a value the server rejected (`pinned` is false then) —
  // and not when only a lower env in the chain pins the leg (`pinned` true).
  const ownPinSet = leg.setEnv !== undefined ? !!leg.setEnv : !!leg.pinned;
  if (ownPinSet) {
    const next = leg.chain?.slice(1).find((link) => link.accepted)?.env || leg.selector || "code default";
    return `Unpin · follow ${next} (${modelLabel(catalog, leg.unpinnedModel)})`;
  }
  // For a leg on an OVERRIDDEN selector it returns the whole selector to the
  // registry default (every follower moves).
  const selector = !leg.pinEnv && leg.selector ? selectorByKey[leg.selector] : null;
  const back = selector?.overridden ? selectorUnpinnedModel(selector, selectorByKey) : null;
  if (!back) return null;
  const to = selector.derivesFrom ? `following ${selector.derivesFrom}` : "the registry default";
  return `Remove the ${leg.selector} override · back to ${to} (${modelLabel(catalog, back)})`;
}

// What the picker needs to know to change one leg of a lane.
function pickerTarget({ data, catalog, selectorByKey, lane, leg, which, env }) {
  const siblings = leg.pinEnv || !leg.selector ? []
    : data.lanes.filter((l) => l.id !== lane.id && movesOnEnv(l) && legsOf(l).some((g) => g.selector === leg.selector && !g.pinned));
  const unpinLabel = unpinLabelFor(leg, selectorByKey, catalog);
  return {
    envs: [env],
    accepts: leg.accepts,
    current: leg.model,
    title: which === "primary" ? lane.name : `${lane.name} · ${which}`,
    subtitle: siblings.length
      ? `This lane shares its model with ${siblings.length} other${siblings.length === 1 ? "" : "s"}. A change moves all of them.`
      : lane.describe,
    canUnpin: !!unpinLabel,
    unpinLabel,
  };
}

export default function useModelChanges() {
  const { lane: laneParam, set: setHubParams } = useHubParams();
  const { data, loading, error, load, invalidate } = useRegistry();
  const { draft, changes, laneChanged, effectiveLeg, selectorByKey, unverifiedDrafts, setDraftValue, holdsOf, discardEnv, discardAll } = useDraft(data, invalidate);
  const [review, setReview] = useState(false);
  // Models found through live search, merged into the catalog for labels.
  const [discovered, setDiscovered] = useState({});
  // Picker dialog target (pickerTarget).
  const [find, setFind] = useState(null);
  // Model being moved off of, while its dialog is open.
  const [migrating, setMigrating] = useState(null);

  useVisiblePageRefresh(() => load({ background: true }), {
    intervalMs: 60_000,
    enabled: !loading && Object.keys(draft).length === 0 && !find && !review && !migrating,
  });

  const catalog = useMemo(() => ({ ...(data?.models || {}), ...discovered }), [data, discovered]);
  const envForLeg = useCallback((leg) => envForLegIn(leg, selectorByKey), [selectorByKey]);

  // Open the picker for a leg. The dialog probes the pick before it lands.
  const openPicker = (lane, leg, which) => {
    const env = envForLeg(leg);
    if (!env) return;
    invalidate();
    setFind(pickerTarget({ data, catalog, selectorByKey, lane, leg, which, env }));
  };

  // ?lane=<id>: open that lane's picker once, drop the param.
  useEffect(() => {
    if (!laneParam || !data) return;
    const lane = data.lanes.find((l) => l.id === laneParam);
    setHubParams({ lane: null });
    if (lane && !lane.lock && envForLeg(lane.primary)) openPicker(lane, lane.primary, "primary");
  }, [laneParam, data]);

  const onFound = (envs, model) => {
    if (model.id !== UNPIN) {
      setDiscovered((prev) => ({ ...prev, [model.id]: discoveredEntry(model, prev[model.id] || catalog[model.id], model.cap || find?.accepts?.cap) }));
    }
    envs.forEach((env) => setDraftValue(env, model.id, model.unverified ? model.label || model.id : null));
    // A locked lane that follows a drafted selector through its own unset env
    // is held where it is (the hold is a pin line in the env block).
    for (const [pinEnv, current] of envs.flatMap(holdsOf)) setDraftValue(pinEnv, current);
    setFind(null);
    setReview(true);
  };

  const startMove = (fromId) => {
    invalidate();
    setMigrating(fromId);
  };

  const drafted = { data, catalog, changes, laneChanged, effectiveLeg };
  const overlays = data && (
    <UiSurface density="comfortable" className="contents">
      {unverifiedDrafts.length > 0 && (
        <div className="text-14 text-alert-fg" role="alert">
          Drafted UNVERIFIED — the provider check could not run on this server: {unverifiedDrafts}. Confirm each id is enabled for the prod account before applying.
        </div>
      )}

      {changes.length > 0 && <PendingBar {...drafted} onDiscard={discardAll} onReview={() => setReview(true)} />}
      {review && <ReviewDialog {...drafted} unverifiedDrafts={unverifiedDrafts} onClose={() => setReview(false)} />}
      {find && <PickModelDialog target={find} catalog={catalog} onClose={() => setFind(null)} onPick={(model) => onFound(find.envs, model)} />}
      {migrating && <MigrationSetDialog fromId={migrating} data={data} catalog={catalog} onClose={() => setMigrating(null)} onDraft={(envs, model) => onFound(envs, model)} />}
    </UiSurface>
  );
  return { data, error, loading, load, catalog, draft, laneChanged, effectiveLeg, envForLeg, openPicker, discardEnv, startMove, overlays };
}
