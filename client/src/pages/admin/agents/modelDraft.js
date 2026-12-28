// Pure helpers behind the Models tab's change composer: which legs a lane
// runs, what the draft resolves each leg to, the one-change-per-env list the
// review dialog shows, and the whole-model migration set. No React, no fetch —
// everything here is unit-testable against the GET /admin/agents/models shape.

// Draft value meaning "delete this env var in Railway" — a pinned leg then
// falls back to its selector / code default (`process.env.PIN || …`).
export const UNPIN = "__unpin__";

export function modelLabel(catalog, id) {
  if (!id) return "—";
  return catalog[id]?.label || id;
}

// Every leg a lane runs or falls back to: primary, fallback, the fallback's
// retry, and any parallel arms.
export const legsOf = (lane) => [lane.primary, lane.fallback, lane.retry, ...(lane.also || [])].filter(Boolean);

// A managed agent's model is embedded when the agent is registered with
// Anthropic; a registry env change reaches it at the next registration, not on
// restart. Such a lane never rides a selector change or a bulk migration.
export const movesOnEnv = (lane) => lane.lock?.kind !== "registration";

// Catalog entry for a model picked through live search / the newest list.
// Keeps whatever the catalog already knew (caps, deep-only); a fresh find is
// offered only for the modality (or, for a migration set, the modalities) it
// was found for.
export function discoveredEntry(model, prior, cap) {
  return {
    ...(prior || {}),
    label: model.label || model.id,
    provider: model.provider,
    caps: prior?.caps?.length ? prior.caps : [].concat(cap || "text"),
    status: "current",
    discovered: !prior || !!prior.discovered,
    ...(model.requiresDeep || prior?.requires === "deep" ? { requires: "deep" } : {}),
  };
}

// A selector's drafted value, following registry aliases: a selector that
// derives from another (OPENAI_SMS_DRAFT ← OPENAI_FAST while unset) moves
// with its parent's draft unless drafted itself. Deleting a selector override
// (UNPIN) lands on the registry's code default, or on the parent it derives from.
export function selectorDraftFor(selectorByKey, draft) {
  const resolve = (key) => {
    const s = selectorByKey[key];
    if (!s) return undefined;
    if (draft[s.env] === UNPIN) return s.unpinnedModel || (s.derivesFrom ? resolve(s.derivesFrom) || selectorByKey[s.derivesFrom]?.current : undefined);
    if (draft[s.env]) return draft[s.env];
    if (s.derived && s.derivesFrom) return resolve(s.derivesFrom);
    return undefined;
  };
  return resolve;
}

// What a selector-fed leg returns to once the selector's ACTIVE override is
// deleted: the server's after-unpin model (next set alias, else the registry
// default), or the parent a derived selector follows.
export const selectorUnpinnedModel = (s, selectorByKey) => s.unpinnedModel || (s.derivesFrom ? selectorByKey[s.derivesFrom]?.current : null) || null;

// The env var an unpin DELETES: the one actually set in Railway (a legacy
// alias such as MODEL_OPENAI_BEST or OPENAI_MODEL), not the canonical name
// the composer writes new values to.
const deleteEnvOf = (c) => c.deleteEnv || c.env;

// Two lanes can be set through ONE variable (the legacy OPENAI_MODEL behind both
// OPENAI_PROPERTY_MODEL and OPENAI_TRANSCRIPT_LABEL_MODEL), so deleting it for
// one lane unpins the other. The draft with those lanes' unpins added; a lane
// drafted onto its own value keeps that.
const envLinksOf = (leg) => leg.chain || (leg.pinEnv ? [{ env: leg.pinEnv, setEnv: leg.setEnv }] : []);
export function withSharedDeletes(data, draft) {
  const links = (data?.lanes || []).flatMap(legsOf).flatMap(envLinksOf).filter((l) => l.setEnv);
  const deleted = new Set(links.filter((l) => draft[l.env] === UNPIN).map((l) => l.setEnv));
  const added = links.filter((l) => deleted.has(l.setEnv) && !draft[l.env]).map((l) => [l.env, UNPIN]);
  return added.length ? { ...draft, ...Object.fromEntries(added) } : draft;
}

// Walk a server env chain (resolveEnvChain in model-switchboard.js: `chain`
// highest precedence first, `chainBase` = the selector / model at the bottom)
// with the draft applied — the ONE place the composer decides where an
// env-pinned leg lands. At each link: a drafted value wins; a drafted delete
// falls to a still-set alias, else to the next link; an accepted current value
// wins; an unset or runtime-REJECTED one falls through. Returns the model and
// the link env that supplies it (null = the selector / code default).
export function walkChain(leg, draft, selectorDraft) {
  for (const link of leg.chain) {
    const drafted = draft[link.env];
    if (drafted === UNPIN) {
      if (link.afterUnpin) return { model: link.afterUnpin, env: link.env };
      continue;
    }
    if (drafted) return { model: drafted, env: link.env };
    if (link.accepted) return { model: link.model, env: link.env };
  }
  const base = leg.chainBase || {};
  return { model: (base.selector && selectorDraft(base.selector)) || base.model, env: null };
}

// Legs without a chain (registry tier / route / policy legs, and D() pins with
// a code-literal default): a lane pin wins over its selector, exactly as
// `process.env.PIN || MODELS.TIER` does at boot.
function plainLegModel(leg, draft, selectorDraft) {
  if (leg.pinEnv && draft[leg.pinEnv] === UNPIN) return (leg.selector && selectorDraft(leg.selector)) || leg.unpinnedModel;
  if (leg.pinEnv && draft[leg.pinEnv]) return draft[leg.pinEnv];
  if (leg.pinEnv && leg.pinned) return leg.model;
  return (leg.selector && selectorDraft(leg.selector)) || leg.model;
}

// Effective model for a leg after the draft.
export function effectiveLegFor(draft, selectorDraft) {
  return (leg) => {
    if (!leg) return null;
    return leg.chain ? walkChain(leg, draft, selectorDraft).model : plainLegModel(leg, draft, selectorDraft);
  };
}

// Where a leg's model actually comes from: its own env pin, else the shared
// selector it follows (a change there moves every lane on that selector).
export const envForLeg = (leg, selectorByKey) => leg.pinEnv || (leg.selector && selectorByKey[leg.selector]?.env) || null;

// Does this leg move when `env` changes, given the rest of the draft? A plain
// leg only on its own pin. A chained leg on the first link the walk would stop
// at — so voice_relay follows VOICE_RELAY_MODEL while its inbound override is
// unset, rejected, or drafted for deletion, and not once it is set or drafted.
const legFollowsEnv = (leg, env, draft) => {
  if (!leg) return false;
  if (!leg.chain) return leg.pinEnv === env;
  for (const link of leg.chain) {
    if (link.env === env) return true;
    const drafted = draft[link.env];
    if (drafted === UNPIN ? !!link.afterUnpin : drafted || link.accepted) return false;
  }
  return false;
};

// The env a bulk move sets to move this leg: the chain link supplying it
// today, else its own pin when nothing but a code default sits below it.
// null = the leg moves through its selector.
function supplyingEnv(leg) {
  if (!leg.pinEnv) return null;
  if (!leg.chain) return leg.pinned || !leg.selector ? leg.pinEnv : null;
  const supplied = walkChain(leg, {}, () => undefined).env;
  if (supplied) return supplied;
  return leg.chainBase?.selector ? null : leg.pinEnv;
}

// Is the leg held by an env (not its selector) once the draft applies?
function pinnedAfterDraft(leg, draft, selectorDraft) {
  if (leg.chain) return walkChain(leg, draft, selectorDraft).env !== null;
  const own = leg.pinEnv && draft[leg.pinEnv];
  return own ? own !== UNPIN : !!leg.pinned;
}

// What the leg would run on if its OWN pin were not set, under the rest of
// the draft (a change setting that pin to exactly this is a no-op).
function baseAfterDraft(leg, draft, selectorDraft) {
  if (leg.chain) return walkChain(leg, { ...draft, [leg.pinEnv]: UNPIN }, selectorDraft).model;
  return (leg.selector && selectorDraft(leg.selector)) || leg.unpinnedModel || leg.model;
}

// Holds that must accompany a selector draft: a LOCKED lane that follows the
// selector through an unset per-lane env is pinned at its current model, so
// the shared change cannot move it (mentions_prober on WORKHORSE via
// MODEL_MENTIONS). A locked follower with no env of its own cannot be held —
// the composer warns about it instead (sealed_eval's Claude leg on SMS_SONNET).
export function holdsFor(data, selectorKey) {
  const holds = {};
  if (!data) return holds;
  for (const l of data.lanes) {
    if (!l.lock || !movesOnEnv(l)) continue;
    for (const leg of legsOf(l)) {
      if (leg.selector === selectorKey && !leg.pinned && leg.pinEnv && !holds[leg.pinEnv]) holds[leg.pinEnv] = leg.model;
    }
  }
  return holds;
}

// The change a drafted SELECTOR env makes: its followers, plus holds for any
// locked selector that derives from it.
function selectorChanges(data, draft, selectorDraft, s) {
  const drafted = draft[s.env];
  const unpin = drafted === UNPIN;
  if (!drafted || (unpin && !s.overridden)) return [];
  const next = unpin ? selectorDraft(s.key) : drafted;
  if (!unpin && next === s.current) return [];
  // Followers = this selector plus any unlocked selector that derives from
  // it and is not set or drafted on its own. A LOCKED derived selector is
  // held at its current model with a pin line of its own.
  const derived = data.selectors.filter((d) => d.derived && d.derivesFrom === s.key && !draft[d.env]);
  const held = derived.filter((d) => d.lock);
  const moving = derived.filter((d) => !d.lock);
  const keys = [s.key, ...moving.map((d) => d.key)];
  const follows = (leg) => leg && keys.includes(leg.selector) && !pinnedAfterDraft(leg, draft, selectorDraft);
  const following = data.lanes.filter((l) => movesOnEnv(l) && legsOf(l).some(follows));
  const change = {
    env: s.env,
    from: s.current,
    to: next,
    unpin,
    deleteEnv: unpin ? s.overrideEnv || s.env : undefined,
    label: `${s.key} selector${moving.length ? ` (+ ${moving.map((d) => d.key).join(", ")}, unset so it follows)` : ""}`,
    lanes: following.length,
    laneNames: following.map((l) => l.name),
    // Locked followers the composer could not hold (no env of their own).
    lockedLanes: following.filter((l) => l.lock).map((l) => l.name),
    uncheckedLanes: following.filter((l) => l.continuity === "unchecked").length,
    restart: true,
  };
  const holds = held.map((d) => ({ env: d.env, from: d.current, to: d.current, hold: true, label: `${d.key} held at its current model (locked; it would otherwise follow ${s.key})`, lanes: 0, restart: true }));
  return [change, ...holds];
}

// The change a drafted PIN env makes, aggregated over every lane leg that
// moves with it (its own pin, or a lower link its chain currently rides).
function pinChange(data, draft, selectorDraft, l, leg) {
  const env = leg.pinEnv;
  const next = draft[env];
  const unpin = next === UNPIN;
  const sharing = data.lanes.filter((x) => legsOf(x).some((g) => legFollowsEnv(g, env, draft)));
  const legOf = (x) => legsOf(x).find((g) => legFollowsEnv(g, env, draft));
  const effective = effectiveLegFor(draft, selectorDraft);
  // Unpinning a shared env can land its lanes on different models — and
  // an UNSET shared env's lanes may sit on different models today (one on
  // its selector, one on a literal default), so setting it moves them all.
  const destinations = unpin ? [...new Set(sharing.map((x) => effective(legOf(x))))] : [next];
  const sources = [...new Set(sharing.map((x) => legOf(x).model))];
  if (!unpin && sharing.every((x) => next === baseAfterDraft(legOf(x), draft, selectorDraft) && !legOf(x).pinned)) return null;
  // A hold keeps EVERY follower where it is; if any sharing lane sits on a
  // different model today, setting the env moves that lane.
  const hold = !unpin && sharing.every((x) => !legOf(x).pinned && next === legOf(x).model);
  const label = hold
    ? `${l.name} held at its current model (locked; it would otherwise follow ${leg.selector})`
    : sharing.length > 1 ? `${env} (${sharing.map((x) => x.name).join(", ")})` : `${l.name}${leg === l.primary ? "" : " · backup"}`;
  return {
    env,
    from: leg.model,
    sources,
    to: destinations[0],
    destinations,
    unpin,
    hold,
    deleteEnv: unpin ? leg.setEnv || env : undefined,
    label,
    lanes: sharing.length,
    laneNames: sharing.map((x) => x.name),
    uncheckedLanes: sharing.filter((x) => x.continuity === "unchecked").length,
    // Timing comes from the leg the env feeds (a live fallback pin
    // applies on the next request even if the primary is boot-time).
    restart: sharing.some((x) => !legOf(x).live),
  };
}

// Unpins that delete the SAME variable are one change: one line to act on,
// naming every lane it moves and any locked lane among them.
function mergeSharedDeletes(data, changes) {
  const out = new Map();
  for (const c of changes) {
    const key = c.unpin ? deleteEnvOf(c) : c.env;
    const prior = out.get(key);
    if (!prior || !c.unpin) {
      out.set(prior ? `${key} ${c.env}` : key, c);
      continue;
    }
    const union = (field) => [...new Set([...(prior[field] || []), ...(c[field] || [])])];
    const laneNames = union("laneNames");
    const lanes = data.lanes.filter((l) => laneNames.includes(l.name));
    out.set(key, {
      ...prior,
      sources: union("sources"),
      destinations: union("destinations"),
      label: key,
      lanes: lanes.length,
      laneNames,
      lockedLanes: lanes.filter((l) => l.lock).map((l) => l.name),
      uncheckedLanes: lanes.filter((l) => l.continuity === "unchecked").length,
      restart: prior.restart || c.restart,
    });
  }
  return [...out.values()];
}

// One change per env var, computed from the COMPLETE draft: selectors (with
// derived aliases and locked holds), then pins aggregated by env.
export function computeChanges({ data, draft, selectorDraft }) {
  if (!data) return [];
  const byEnv = new Map();
  for (const s of data.selectors) {
    for (const change of selectorChanges(data, draft, selectorDraft, s)) byEnv.set(change.env, change);
  }
  for (const l of data.lanes) {
    for (const leg of legsOf(l)) {
      const env = leg?.pinEnv;
      if (!env || !draft[env] || byEnv.has(env)) continue;
      const change = pinChange(data, draft, selectorDraft, l, leg);
      if (change) byEnv.set(env, change);
    }
  }
  return mergeSharedDeletes(data, [...byEnv.values()]);
}

export const destinationLabel = (change, catalog) => (change.destinations || [change.to]).map((id) => modelLabel(catalog, id)).join(" / ");
export const sourceLabel = (change, catalog) => (change.sources || [change.from]).map((id) => modelLabel(catalog, id)).join(" / ");

// Unpins are deletions: Railway has no "unset" syntax, so the line is an
// instruction rather than an assignment.
export function envBlockOf(changes, catalog) {
  return changes.map((c) => (c.unpin ? `# delete ${deleteEnvOf(c)}  (unpin → ${destinationLabel(c, catalog)})` : `${c.env}=${c.to}`)).join("\n");
}

// Can the target model serve what this env feeds (provider, modality, deep-only)?
// A catalog-only env (voice_relay's inbound override) takes only the ids its
// runtime allowlist names (`accepts.allowedIds`) — anything else is rejected
// at the call site after the restart.
function incompatibility(accepts, target, targetId) {
  if (!target) return "unknown model";
  if (!accepts) return null;
  if (accepts.catalogOnly && !accepts.allowedIds?.includes(targetId)) return "not on this lane's model allowlist";
  if (!accepts.providers.includes(target.provider)) return "different provider";
  // Empty caps = the server only knows the id (audio / embedding / image
  // models the registry resolves to), not a model that serves every modality.
  if (!target.caps?.includes(accepts.cap)) return `no ${accepts.cap} support`;
  if (target.requires === "deep" && !accepts.deep) return "deep-audit only";
  return null;
}

// Per-lane envs: set pins, plus unset envs whose code default is the source
// (LAWN_WRITER_MODEL unset → gpt-5.5 still moves by setting it). An unset
// env over a SELECTOR is not listed — that leg moves through its selector.
// A chained leg is grouped under the link that SUPPLIES its model (Sandy on
// VOICE_RELAY_MODEL while its inbound override is unset), never its own
// unset pin — setting that would silently decouple it from the shared env.
function pinMigrationEntries(data, fromId, seen) {
  const out = [];
  const follows = (g, env) => legFollowsEnv(g, env, {});
  for (const l of data.lanes) {
    if (!movesOnEnv(l)) continue;
    for (const leg of legsOf(l)) {
      const env = leg.model === fromId ? supplyingEnv(leg) : null;
      if (!env || seen.has(env)) continue;
      seen.add(env);
      const lanes = data.lanes.filter((x) => legsOf(x).some((g) => follows(g, env)));
      const collateral = lanes.flatMap((x) => legsOf(x).filter((g) => follows(g, env) && g.model !== fromId).map((g) => ({ lane: x, model: g.model })));
      const label = lanes.length > 1 ? `${lanes.length} lanes on one pin` : `${l.name}${leg === l.primary ? "" : " · backup"}`;
      const accepts = lanes.flatMap(legsOf).find((g) => g.pinEnv === env)?.accepts || leg.accepts;
      // A pin that belongs to a locked lane is the lock itself.
      const blockedBy = lanes.every((x) => x.lock) ? l.lock?.label || "locked" : null;
      out.push({ entry: { env, kind: "pin", label, lanes, accepts, ...(blockedBy ? {} : { collateral }) }, blockedBy });
    }
  }
  return out;
}

// Whole-model migration: every env that currently resolves to `fromId`,
// grouped by what has to happen before it can move to `toId`.
//   eligible — every lane the env feeds is verified (a deterministic checker
//              gates the output), not inbound, not locked
//   shadow   — judged lanes: a judge or replay eval can score the new model
//              first, so run it shadow before promoting
//   approval — inbound content (prompt-injection surface widens on a switch)
//              or unchecked lanes (nothing catches a regression except the owner)
//   blocked  — locked, no env to set, or the target cannot serve the env
// An env is classified by its WORST follower, so drafting the eligible group
// never moves a lane that needed a closer look.
const GROUP_RANK = { eligible: 0, shadow: 1, approval: 2, blocked: 3 };
export function buildMigrationSet({ data, catalog, fromId, toId }) {
  const groups = { eligible: [], shadow: [], approval: [], blocked: [] };
  if (!data || !fromId) return groups;
  const target = toId ? catalog[toId] : null;
  const laneGroup = (lane) => {
    // A locked lane that follows a shared setting moves with it by design
    // (the composer warns); it still needs the owner's look, not a bulk move.
    if (lane.lock) return ["approval", `locked: ${lane.lock.label || "by ruling"}`];
    if (lane.inbound) return ["approval", "carries customer content"];
    if (lane.continuity === "unchecked") return ["approval", "unchecked after a switch"];
    if (lane.continuity === "judged") return ["shadow", "judged — run shadow first"];
    return ["eligible", "verified by a deterministic check"];
  };
  const push = (entry) => {
    let group = "eligible";
    const reasons = new Set();
    for (const lane of entry.lanes) {
      const [g, why] = laneGroup(lane);
      if (GROUP_RANK[g] > GROUP_RANK[group]) group = g;
      if (g !== "eligible") reasons.add(why);
    }
    // An UNSET shared env whose other followers sit on a different default:
    // setting it moves them too, so the owner reviews it — never a bulk move.
    if (entry.collateral?.length) {
      if (GROUP_RANK.approval > GROUP_RANK[group]) group = "approval";
      reasons.add(`also moves ${entry.collateral.map((c) => c.lane.name).join(", ")} off ${[...new Set(entry.collateral.map((c) => modelLabel(catalog, c.model)))].join(", ")}`);
    }
    const bad = toId ? incompatibility(entry.accepts, target, toId) : null;
    if (bad) {
      group = "blocked";
      reasons.add(bad);
    }
    const { collateral: _collateral, ...rest } = entry;
    groups[group].push({ ...rest, reasons: [...reasons] });
  };
  const seen = new Set();
  for (const s of data.selectors || []) {
    if (s.current !== fromId) continue;
    seen.add(s.env);
    const derived = (data.selectors || []).filter((d) => d.derived && d.derivesFrom === s.key && !d.lock);
    const keys = [s.key, ...derived.map((d) => d.key)];
    const lanes = data.lanes.filter((l) => movesOnEnv(l) && legsOf(l).some((g) => keys.includes(g.selector) && !g.pinned));
    if (s.lock) {
      groups.blocked.push({ env: s.env, kind: "selector", label: `${s.key} selector`, lanes, accepts: s.accepts, reasons: [s.lock.label || "locked"] });
      continue;
    }
    push({ env: s.env, kind: "selector", label: `${s.key} selector`, lanes, accepts: s.accepts });
  }
  // A leg the code hardcodes (no env, no selector) cannot move at all — it is
  // listed as blocked so "everything on X" really is everything.
  for (const l of data.lanes) {
    for (const leg of legsOf(l)) {
      if (leg.model !== fromId || leg.pinEnv || leg.selector) continue;
      groups.blocked.push({ env: null, kind: "fixed", label: `${l.name}${leg === l.primary ? "" : " · backup"}`, lanes: [l], accepts: leg.accepts, reasons: ["fixed in code"] });
    }
  }
  for (const entry of pinMigrationEntries(data, fromId, seen)) {
    if (entry.blockedBy) groups.blocked.push({ ...entry.entry, reasons: [entry.blockedBy] });
    else push(entry.entry);
  }
  return groups;
}
