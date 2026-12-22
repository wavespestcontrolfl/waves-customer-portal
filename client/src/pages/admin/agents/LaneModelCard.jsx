// admin-ui-standard: v1
import React from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { Badge, Button, cn } from "../../../components/ui";
import { SourceLabel } from "../../../components/admin/brandMarks";
import { UNPIN, modelLabel } from "./modelDraft";

// One AI lane on the Models tab, as a row in its area's card: the lane, the
// model it runs on now and its backup, and the Change button. What the lane
// does, why it is locked, its other legs and what would catch a regression
// after a switch open under the row. Nothing about env variables or file paths
// lives on a row — the owner thinks in lanes and models; the env lines appear
// only in the review dialog's copy block.

export const CONTINUITY = {
  judged: { label: "Judged", tone: "accent", help: "A judge or replay eval scores this lane against human truth, so a switch is checked." },
  verified: { label: "Verified", tone: "neutral", help: "A deterministic checker gates the output; bad output is rejected, not sent." },
  unchecked: { label: "Unchecked", tone: "neutral", help: "Nothing catches a regression after a switch except you." },
};

// The maker's logo and the model's name (owner: no provider / id text under the name).
export function ModelChip({ catalog, id }) {
  if (!id) return <span className="text-ink-tertiary">—</span>;
  const m = catalog[id];
  return (
    <span className="inline-flex flex-wrap items-baseline gap-1.5">
      <SourceLabel kind={m?.provider} className="text-zinc-900">{m?.label || id}</SourceLabel>
      {m?.discovered && <Badge className="whitespace-nowrap">new</Badge>}
    </span>
  );
}

function DisclosureButton({ open, onClick, label }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      aria-label={label}
      className="inline-flex h-11 w-11 cursor-pointer border-0 bg-transparent flex-shrink-0 items-center justify-center rounded-sm text-ink-secondary hover:bg-zinc-100 hover:text-zinc-900 u-focus-ring"
    >
      {open ? <ChevronUp size={15} strokeWidth={2} /> : <ChevronDown size={15} strokeWidth={2} />}
    </button>
  );
}

function DiscardButton({ onClick, label }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} className="inline-flex h-11 w-11 cursor-pointer border-0 bg-transparent items-center justify-center rounded-sm text-ink-secondary hover:bg-zinc-100 hover:text-zinc-900 u-focus-ring">
      <X size={14} strokeWidth={2} />
    </button>
  );
}

// The two lines a row is read for: the model now, and what the lane degrades to.
function ModelLines({ lane: l, catalog, effectiveLeg, backupLeg, retryLeg }) {
  const primaryNow = effectiveLeg(l.primary);
  return (
    <span className="flex min-w-0 flex-1 basis-36 flex-col gap-0.5 text-14 text-ink-secondary md:basis-0 md:flex-[3]">
      <span>
        Runs on <ModelChip catalog={catalog} id={primaryNow} />
        {primaryNow !== l.primary.model && <span className="text-ink-tertiary"> · was {modelLabel(catalog, l.primary.model)}</span>}
      </span>
      <span>
        {backupLeg ? (
          <>
            {l.fanout ? "Alongside" : "Backup"} <ModelChip catalog={catalog} id={effectiveLeg(backupLeg)} />
            {retryLeg && (
              <>
                {l.fanout ? " retried on" : " then"} <ModelChip catalog={catalog} id={effectiveLeg(retryLeg)} />
              </>
            )}
          </>
        ) : (
          <span className="text-ink-tertiary">No backup</span>
        )}
        {l.also?.map((a) => (
          <span key={a.pinEnv || a.model}>
            {" "}· also runs <ModelChip catalog={catalog} id={effectiveLeg(a)} />
          </span>
        ))}
      </span>
    </span>
  );
}

// The lane's main model: a locked lane has no action (the badge by its name
// says why), a lane with no env is fixed in code, the rest open the picker.
function PrimaryAction({ lane: l, catalog, draft, envForLeg, onPick, onDiscard }) {
  const env = envForLeg(l.primary);
  const drafted = env && draft[env];
  if (l.lock) return null;
  if (!env) return <span className="text-14 text-ink-tertiary">fixed in code</span>;
  return (
    <>
      <Button size="sm" onClick={() => onPick(l, l.primary, "primary")}>
        {!drafted ? "Change" : drafted === UNPIN ? "Unpinned" : modelLabel(catalog, drafted)}
      </Button>
      {drafted && <DiscardButton onClick={() => onDiscard(env)} label={`Discard change to ${l.name}`} />}
    </>
  );
}

function LaneDetails({ lane: l, cont, extraLegs, catalog, draft, effectiveLeg, envForLeg, onPick, onDiscard }) {
  return (
    <div className="flex w-full flex-col gap-3 border-t border-hairline border-zinc-200 pt-3 text-14">
      {l.describe && <span className="text-ink-secondary">{l.describe}</span>}
      {extraLegs.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {extraLegs.map(({ leg, which }) => {
            const env = envForLeg(leg);
            const d = env && draft[env];
            return (
              <div key={`${which}:${leg.pinEnv || leg.model}`} className="flex items-center gap-2 rounded-sm border-hairline border-zinc-200 bg-white px-3 py-2">
                <span className="text-14 text-ink-tertiary">{which}</span>
                <ModelChip catalog={catalog} id={effectiveLeg(leg)} />
                {env && !l.lock ? (
                  <Button size="sm" onClick={() => onPick(l, leg, which)}>
                    {d ? (d === UNPIN ? "Unpinned" : "Changed") : "Change"}
                  </Button>
                ) : (
                  <span className="text-14 text-ink-tertiary">fixed</span>
                )}
                {d && <DiscardButton onClick={() => onDiscard(env)} label={`Discard change to ${l.name} ${which}`} />}
              </div>
            );
          })}
        </div>
      )}
      <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
        {l.lock && (
          <>
            <dt className="text-14 text-ink-tertiary">Locked</dt>
            <dd className="m-0 text-ink-secondary">{l.lock.detail || "not switchable here"}</dd>
          </>
        )}
        <dt className="text-14 text-ink-tertiary">Continuity</dt>
        <dd className="m-0 text-ink-secondary">{cont.help}</dd>
        <dt className="text-14 text-ink-tertiary">Applies</dt>
        <dd className="m-0 text-ink-secondary">{l.applies === "live" ? "next request" : l.applies === "registration" ? "when the agent is next registered with Anthropic — not on restart" : "after the Railway restart"}</dd>
        {l.note && (
          <>
            <dt className="text-14 text-ink-tertiary">Notes</dt>
            <dd className="m-0 text-ink-secondary">{l.note}</dd>
          </>
        )}
        {l.inbound && (
          <>
            <dt className="text-14 text-ink-tertiary">Content</dt>
            <dd className="m-0 text-ink-secondary">Prompt carries customer or third-party content.</dd>
          </>
        )}
      </dl>
    </div>
  );
}

export default function LaneModelCard({ lane, catalog, draft, changed, effectiveLeg, envForLeg, open, onToggle, onPick, onDiscard }) {
  const l = lane;
  const cont = CONTINUITY[l.continuity] || CONTINUITY.unchecked;
  // On a `skipsEqualLeg` lane a leg that resolves to the same model as the one
  // before it is never called. Derived from the DRAFTED models (not the server's
  // `skipped` snapshot) so the preview shows the chain that runs after restart:
  // splitting the retry model re-arms the rung, drafting a primary onto its
  // backup skips it. The leg stays pickable — its selector still moves the lane.
  const eqLeg = (a, b) => !!(l.skipsEqualLeg && a && b && effectiveLeg(a) === effectiveLeg(b));
  const fallbackSkipped = eqLeg(l.primary, l.fallback);
  const retrySkipped = !fallbackSkipped && eqLeg(l.fallback, l.retry);
  const skippedNote = (skipped, which) => (skipped ? `${which} (skipped — same model)` : which);
  const backupLeg = fallbackSkipped ? l.retry : l.fallback;
  const retryLeg = fallbackSkipped || retrySkipped ? null : l.retry;
  const extraLegs = [
    { leg: l.fallback, which: skippedNote(fallbackSkipped, l.fanout ? "parallel arm" : "backup") },
    { leg: l.retry, which: skippedNote(retrySkipped, "retry") },
    ...(l.also || []).map((a) => ({ leg: a, which: "parallel arm" })),
  ].filter((x) => x.leg);
  const legProps = { lane: l, catalog, draft, effectiveLeg, envForLeg, onPick, onDiscard };

  // On a phone the name takes the first line; the models and the buttons share
  // the next one, and a long drafted-model button drops to a line of its own.
  return (
    <li
      id={`lane-model-${l.id}`}
      data-lane-model={l.id}
      className={cn("flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-hairline border-zinc-200 px-3 py-3 first:border-t-0 md:gap-x-3 md:px-4", changed && "bg-zinc-50")}
    >
      <span className="flex w-full min-w-0 flex-wrap items-center gap-1.5 text-16 font-semibold text-zinc-900 md:w-auto md:basis-0 md:flex-[2]">
        {l.name}
        {l.lock && <Badge>{l.lock.label}</Badge>}
        {l.continuity !== "unchecked" && (
          <Badge tone={cont.tone} title={cont.help} className="whitespace-nowrap">
            {cont.label}
          </Badge>
        )}
      </span>
      <ModelLines lane={l} catalog={catalog} effectiveLeg={effectiveLeg} backupLeg={backupLeg} retryLeg={retryLeg} />
      <span className="ml-auto inline-flex items-center gap-1">
        <PrimaryAction {...legProps} />
        <DisclosureButton open={open} onClick={onToggle} label={`${open ? "Hide" : "Show"} details for ${l.name}`} />
      </span>
      {open && <LaneDetails {...legProps} cont={cont} extraLegs={extraLegs} />}
    </li>
  );
}
