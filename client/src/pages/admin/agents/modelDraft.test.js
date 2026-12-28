import { describe, expect, it } from "vitest";
import { UNPIN, buildMigrationSet, computeChanges, discoveredEntry, effectiveLegFor, envBlockOf, holdsFor, selectorDraftFor, sourceLabel, withSharedDeletes } from "./modelDraft";
import { CATALOG, makeData } from "./modelDraft.fixture";

const text = (providers) => ({ providers, cap: "text", deep: false });

const resolve = (data, draft) => {
  const byKey = Object.fromEntries(data.selectors.map((s) => [s.key, s]));
  const selectorDraft = selectorDraftFor(byKey, draft);
  return { selectorDraft, effectiveLeg: effectiveLegFor(draft, selectorDraft) };
};

describe("computeChanges", () => {
  it("a selector draft is one change that lists every unpinned follower, flagging locked and unchecked lanes", () => {
    const data = makeData();
    const draft = { MODEL_FLAGSHIP: "m2" };
    const { selectorDraft, effectiveLeg } = resolve(data, draft);
    const changes = computeChanges({ data, draft, selectorDraft });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ env: "MODEL_FLAGSHIP", from: "m1", to: "m2", lanes: 3, restart: true, lockedLanes: ["Deep audit"], uncheckedLanes: 0 });
    expect(changes[0].laneNames).toEqual(["SMS intent", "SMS draft", "Deep audit"]);
    // Pinned lanes keep their pin; unpinned followers move.
    expect(effectiveLeg(data.lanes[0].primary)).toBe("m2");
    expect(effectiveLeg(data.lanes[2].primary)).toBe("m1");
  });

  it("a pin draft and an unpin are separate env changes with the right destinations", () => {
    const data = makeData();
    const draft = { PIN_IB: "m2", PIN_REPORT: UNPIN };
    const { selectorDraft } = resolve(data, draft);
    const changes = computeChanges({ data, draft, selectorDraft });
    expect(changes.map((c) => c.env).sort()).toEqual(["PIN_IB", "PIN_REPORT"]);
    const ib = changes.find((c) => c.env === "PIN_IB");
    expect(ib).toMatchObject({ from: "m1", to: "m2", label: "Intelligence Bar", uncheckedLanes: 1 });
    const report = changes.find((c) => c.env === "PIN_REPORT");
    expect(report).toMatchObject({ unpin: true, destinations: ["m1"] });
    expect(envBlockOf(changes, CATALOG)).toBe("PIN_IB=m2\n# delete PIN_REPORT  (unpin → Claude Opus 4.8)");
  });

  it("a pin drafted to the model it would follow anyway is not a change", () => {
    const data = makeData();
    const draft = { PIN_IB: "m1" };
    const { selectorDraft } = resolve(data, draft);
    // PIN_IB is pinned today, so keeping m1 explicitly is still a no-op only
    // once it stops being pinned; the composer keeps it because the pin exists.
    expect(computeChanges({ data, draft, selectorDraft })).toHaveLength(1);
    const draft2 = { MODEL_FLAGSHIP: "m1" };
    expect(computeChanges({ data, draft: draft2, selectorDraft: resolve(data, draft2).selectorDraft })).toHaveLength(0);
  });

  it("deleting a selector override returns every follower to the registry default; no override → nothing to delete", () => {
    const data = makeData();
    // Railway pins FLAGSHIP at m1 while the registry default has moved to m2.
    Object.assign(data.selectors[0], { overridden: true, overrideEnv: "MODEL_FLAGSHIP", codeDefault: "m2", unpinnedModel: "m2" });
    const draft = { MODEL_FLAGSHIP: UNPIN };
    const { selectorDraft, effectiveLeg } = resolve(data, draft);
    const changes = computeChanges({ data, draft, selectorDraft });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ env: "MODEL_FLAGSHIP", from: "m1", to: "m2", unpin: true, lanes: 3 });
    expect(effectiveLeg(data.lanes[0].primary)).toBe("m2");
    expect(envBlockOf(changes, CATALOG)).toBe("# delete MODEL_FLAGSHIP  (unpin → Claude Opus 5)");
    // Set through a legacy alias: the delete line names the alias, and the
    // destination is whatever the server says takes over (here another alias's value).
    Object.assign(data.selectors[0], { overrideEnv: "FLAGSHIP_MODEL_LEGACY", unpinnedModel: "m1" });
    const aliased = computeChanges({ data, draft, selectorDraft: resolve(data, draft).selectorDraft });
    expect(envBlockOf(aliased, CATALOG)).toBe("# delete FLAGSHIP_MODEL_LEGACY  (unpin → Claude Opus 4.8)");
    data.lanes[3].primary.setEnv = "REPORT_MODEL_LEGACY";
    const pinDraft = { PIN_REPORT: UNPIN };
    expect(envBlockOf(computeChanges({ data, draft: pinDraft, selectorDraft: resolve(data, pinDraft).selectorDraft }), CATALOG)).toBe("# delete REPORT_MODEL_LEGACY  (unpin → Claude Opus 4.8)");
    const plain = makeData();
    expect(computeChanges({ data: plain, draft, selectorDraft: resolve(plain, draft).selectorDraft })).toHaveLength(0);
  });

  // #3810 item 2: OPENAI_MODEL sets two lanes at once; deleting it for one moves both.
  const sharedLegacy = () => {
    const data = makeData();
    const leg = (pinEnv, back) => ({ model: "m4", selector: null, pinEnv, setEnv: "OPENAI_MODEL", pinned: true, unpinnedModel: back, accepts: text(["openai"]), live: false });
    data.lanes[2].primary = leg("OPENAI_PROPERTY_MODEL", "m3");
    data.lanes[4].primary = leg("OPENAI_LABEL_MODEL", "m2");
    return data;
  };
  const review = (data, picked) => {
    const draft = withSharedDeletes(data, picked);
    const { selectorDraft, effectiveLeg } = resolve(data, draft);
    return { changes: computeChanges({ data, draft, selectorDraft }), effectiveLeg };
  };

  it("deleting a variable two lanes share is one change that names both, with the locked one flagged", () => {
    const data = sharedLegacy();
    const { changes, effectiveLeg } = review(data, { OPENAI_PROPERTY_MODEL: UNPIN });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ unpin: true, label: "OPENAI_MODEL", deleteEnv: "OPENAI_MODEL", lanes: 2, laneNames: ["Intelligence Bar", "Deep audit"], destinations: ["m3", "m2"], lockedLanes: ["Deep audit"], uncheckedLanes: 1 });
    expect(envBlockOf(changes, CATALOG)).toBe("# delete OPENAI_MODEL  (unpin → GPT-5.6 Terra / Claude Opus 5)");
    expect(effectiveLeg(data.lanes[4].primary)).toBe("m2");
  });

  it("a lane with its own value, or its own variable, is not moved by the shared delete", () => {
    const data = sharedLegacy();
    const kept = review(data, { OPENAI_PROPERTY_MODEL: UNPIN, OPENAI_LABEL_MODEL: "m4" });
    expect(kept.effectiveLeg(data.lanes[4].primary)).toBe("m4");
    expect(kept.changes.find((c) => c.unpin).laneNames).toEqual(["Intelligence Bar"]);
    data.lanes[4].primary.setEnv = "OPENAI_LABEL_MODEL";
    expect(review(data, { OPENAI_PROPERTY_MODEL: UNPIN }).changes.map((c) => c.laneNames)).toEqual([["Intelligence Bar"]]);
  });

  it("a locked follower with its own unset env is held at its model; one without an env is only warned about", () => {
    const data = makeData();
    // Deep audit (locked) follows FLAGSHIP through an unset per-lane env.
    data.lanes[4].primary = { ...data.lanes[4].primary, pinEnv: "AUDIT_MODEL" };
    expect(holdsFor(data, "FLAGSHIP")).toEqual({ AUDIT_MODEL: "m1" });
    expect(holdsFor(data, "OPENAI_FAST")).toEqual({});
    const draft = { MODEL_FLAGSHIP: "m2", ...holdsFor(data, "FLAGSHIP") };
    const { selectorDraft, effectiveLeg } = resolve(data, draft);
    const changes = computeChanges({ data, draft, selectorDraft });
    expect(changes.map((c) => c.env)).toEqual(["MODEL_FLAGSHIP", "AUDIT_MODEL"]);
    expect(changes[0]).toMatchObject({ lanes: 2, lockedLanes: [] });
    expect(changes[1]).toMatchObject({ hold: true, from: "m1", to: "m1", label: "Deep audit held at its current model (locked; it would otherwise follow FLAGSHIP)" });
    expect(effectiveLeg(data.lanes[4].primary)).toBe("m1");
    expect(envBlockOf(changes, CATALOG)).toBe("MODEL_FLAGSHIP=m2\nAUDIT_MODEL=m1");
    // No env to hold with → it moves, and the change says so.
    const plain = makeData();
    const d2 = { MODEL_FLAGSHIP: "m2" };
    expect(computeChanges({ data: plain, draft: d2, selectorDraft: resolve(plain, d2).selectorDraft })[0].lockedLanes).toEqual(["Deep audit"]);
  });

  it("a shared unset env is a hold only when every follower already runs the target", () => {
    const data = makeData();
    // Two photo lanes share GEMINI_SHARED (unset). Lane A already runs m2 via
    // its selector; lane B sits on its literal default m1.
    data.lanes[1].primary = { model: "m2", selector: "FLAGSHIP", pinEnv: "GEMINI_SHARED", pinned: false, unpinnedModel: "m2", accepts: text(["anthropic"]), live: false };
    data.lanes[3].primary = { model: "m1", selector: null, pinEnv: "GEMINI_SHARED", pinned: false, unpinnedModel: "m1", accepts: text(["anthropic"]), live: false };
    const draft = { GEMINI_SHARED: "m2" };
    const changes = computeChanges({ data, draft, selectorDraft: resolve(data, draft).selectorDraft });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ env: "GEMINI_SHARED", hold: false, to: "m2", lanes: 2, sources: ["m2", "m1"] });
    expect(changes[0].label).toBe("GEMINI_SHARED (SMS draft, Report copy)");
    // Both already on m2 → a true hold.
    data.lanes[3].primary = { ...data.lanes[3].primary, model: "m2", unpinnedModel: "m1" };
    const held = computeChanges({ data, draft, selectorDraft: resolve(data, draft).selectorDraft });
    expect(held[0]).toMatchObject({ hold: true, from: "m2", to: "m2" });
  });

  it("a registration-locked managed agent never rides a selector change", () => {
    const data = makeData();
    data.lanes[4].lock = { kind: "registration", label: "Registered agent", detail: "re-register to move it" };
    const draft = { MODEL_FLAGSHIP: "m2" };
    const changes = computeChanges({ data, draft, selectorDraft: resolve(data, draft).selectorDraft });
    expect(changes[0]).toMatchObject({ lanes: 2, lockedLanes: [] });
    expect(changes[0].laneNames).toEqual(["SMS intent", "SMS draft"]);
  });
});

describe("computeChanges · shared unset pin", () => {
  it("names every model the shared env currently moves, not just the first lane's", () => {
    const data = makeData();
    const report = data.lanes.find((l) => l.id === "report_copy");
    report.primary = { ...report.primary, selector: null, pinned: false, setEnv: null };
    data.lanes.push({ id: "wdo_history", name: "WDO history", describe: "Prior history", area: "reports", continuity: "verified", inbound: false, lock: null, fanout: false, applies: "restart", primary: { model: "m3", selector: null, pinEnv: "PIN_REPORT", setEnv: null, pinned: false, unpinnedModel: "m3", accepts: { providers: ["anthropic", "openai"], cap: "text", deep: false }, live: false }, fallback: null, retry: null, also: [] });
    const draft = { PIN_REPORT: "m2" };
    const [c] = computeChanges({ data, draft, selectorDraft: resolve(data, draft).selectorDraft });
    expect(c).toMatchObject({ env: "PIN_REPORT", from: "m1", sources: ["m1", "m3"], to: "m2", lanes: 2 });
    expect(sourceLabel(c, CATALOG)).toBe("Claude Opus 4.8 / GPT-5.6 Terra");
  });
});


describe("walkChain · a leg whose env pin falls back to another env (voice_relay)", () => {
  // Mirrors resolveEnvChain in model-switchboard.js: INBOUND_MODEL → SHARED_MODEL
  // → code default m1. Collections reads SHARED_MODEL directly.
  const link = (env, model = null, extra = {}) => ({ env, setEnv: model ? env : null, model, accepted: !!model, afterUnpin: null, ...extra });
  function chainData({ inbound = null, shared = null, inboundRejected = false } = {}) {
    const data = makeData();
    const sharedLink = link("SHARED_MODEL", shared);
    const inboundLink = inboundRejected
      ? { env: "INBOUND_MODEL", setEnv: "INBOUND_MODEL", model: null, accepted: false, afterUnpin: null }
      : link("INBOUND_MODEL", inbound);
    const base = { selector: null, model: "m1" };
    const sharedModel = shared || "m1";
    const collections = { id: "voice_relay_collections", name: "Collections calls", describe: null, area: "office", continuity: "unchecked", inbound: false, lock: null, fanout: false, applies: "restart", primary: { model: sharedModel, selector: null, pinEnv: "SHARED_MODEL", setEnv: sharedLink.setEnv, pinned: !!shared, unpinnedModel: "m1", accepts: text(["anthropic"]), live: false, chain: [sharedLink], chainBase: base }, fallback: null, retry: null, also: [] };
    const sandy = { id: "voice_relay", name: "Inbound Sandy", describe: null, area: "office", continuity: "unchecked", inbound: false, lock: null, fanout: false, applies: "restart", primary: { model: inbound || sharedModel, selector: null, pinEnv: "INBOUND_MODEL", setEnv: inboundLink.setEnv, pinned: !!inbound || !!shared, unpinnedModel: sharedModel, accepts: text(["anthropic"]), live: false, chain: [inboundLink, sharedLink], chainBase: base }, fallback: null, retry: null, also: [] };
    data.lanes.push(collections, sandy);
    return { data, sandy };
  }
  const changesFor = (data, draft) => computeChanges({ data, draft, selectorDraft: resolve(data, draft).selectorDraft });

  it("override unset: a shared-env change moves both lanes", () => {
    const { data, sandy } = chainData();
    const draft = { SHARED_MODEL: "m2" };
    expect(resolve(data, draft).effectiveLeg(sandy.primary)).toBe("m2");
    const [c] = changesFor(data, draft);
    expect(c).toMatchObject({ env: "SHARED_MODEL", to: "m2", lanes: 2 });
    expect(c.laneNames.sort()).toEqual(["Collections calls", "Inbound Sandy"]);
  });

  it("override active: a shared-env change moves only collections", () => {
    const { data, sandy } = chainData({ inbound: "m2", shared: "m1" });
    const draft = { SHARED_MODEL: "m3" };
    expect(resolve(data, draft).effectiveLeg(sandy.primary)).toBe("m2");
    expect(changesFor(data, draft)).toEqual([expect.objectContaining({ env: "SHARED_MODEL", lanes: 1, laneNames: ["Collections calls"] })]);
  });

  it("unpinning an active override while changing the shared env lands Sandy on the drafted shared value, in both changes", () => {
    const { data, sandy } = chainData({ inbound: "m2" });
    const draft = { INBOUND_MODEL: UNPIN, SHARED_MODEL: "m3" };
    expect(resolve(data, draft).effectiveLeg(sandy.primary)).toBe("m3");
    const changes = changesFor(data, draft);
    expect(changes.find((c) => c.env === "INBOUND_MODEL")).toMatchObject({ unpin: true, to: "m3", destinations: ["m3"] });
    const shared = changes.find((c) => c.env === "SHARED_MODEL");
    expect(shared).toMatchObject({ to: "m3", lanes: 2 });
    expect(shared.laneNames.sort()).toEqual(["Collections calls", "Inbound Sandy"]);
  });

  it("deleting BOTH pins lands Sandy on the bottom of the chain, not the stale shared value", () => {
    const { data, sandy } = chainData({ inbound: "m2", shared: "m3" });
    const draft = { INBOUND_MODEL: UNPIN, SHARED_MODEL: UNPIN };
    expect(resolve(data, draft).effectiveLeg(sandy.primary)).toBe("m1");
    expect(changesFor(data, draft).find((c) => c.env === "INBOUND_MODEL")).toMatchObject({ destinations: ["m1"] });
  });

  it("deleting both pins over a SELECTOR base puts Sandy in a simultaneous selector change", () => {
    const { data, sandy } = chainData({ inbound: "m2", shared: "m3" });
    for (const lane of data.lanes.filter((l) => l.id.startsWith("voice_relay"))) {
      lane.primary = { ...lane.primary, selector: "FLAGSHIP", chainBase: { selector: "FLAGSHIP", model: "m1" } };
    }
    const draft = { INBOUND_MODEL: UNPIN, SHARED_MODEL: UNPIN, MODEL_FLAGSHIP: "m2" };
    expect(resolve(data, draft).effectiveLeg(sandy.primary)).toBe("m2");
    expect(changesFor(data, draft).find((c) => c.env === "MODEL_FLAGSHIP").laneNames).toEqual(expect.arrayContaining(["Inbound Sandy", "Collections calls"]));
  });

  it("setting the override in the same draft as a shared change keeps Sandy out of the shared change", () => {
    const { data } = chainData();
    const draft = { INBOUND_MODEL: "m2", SHARED_MODEL: "m3" };
    expect(changesFor(data, draft).find((c) => c.env === "SHARED_MODEL")).toMatchObject({ lanes: 1, laneNames: ["Collections calls"] });
  });

  it("a REJECTED override is set but not in effect: Sandy follows the shared env, even when both hold the same id", () => {
    const { data, sandy } = chainData({ inboundRejected: true, shared: "m2" });
    const draft = { SHARED_MODEL: "m3" };
    expect(resolve(data, draft).effectiveLeg(sandy.primary)).toBe("m3");
    expect(changesFor(data, draft).find((c) => c.env === "SHARED_MODEL").lanes).toBe(2);
  });

  it("bulk move: Sandy riding the shared env is grouped under it with collections — never its own unset override", () => {
    const { data } = chainData({ shared: "m2" });
    const set = buildMigrationSet({ data, catalog: CATALOG, fromId: "m2", toId: "m1" });
    const all = [...set.eligible, ...set.shadow, ...set.approval, ...set.blocked];
    expect(all.map((e) => e.env)).not.toContain("INBOUND_MODEL");
    const shared = all.find((e) => e.env === "SHARED_MODEL");
    expect(shared.lanes.map((l) => l.name).sort()).toEqual(["Collections calls", "Inbound Sandy"]);
  });

  it("bulk move: a catalog-only override cannot take an id outside its allowlist (e.g. one discovered for another lane)", () => {
    const { data, sandy } = chainData({ inbound: "m2" });
    sandy.primary.accepts = { ...sandy.primary.accepts, catalogOnly: true, allowedIds: ["m1", "m2"] };
    const catalog = { ...CATALOG, m9: { label: "Claude Discovered 9", provider: "anthropic", caps: ["text"], status: "current" } };
    const blocked = buildMigrationSet({ data, catalog, fromId: "m2", toId: "m9" }).blocked.find((e) => e.env === "INBOUND_MODEL");
    expect(blocked.reasons).toContain("not on this lane's model allowlist");
    const allowed = buildMigrationSet({ data, catalog, fromId: "m2", toId: "m1" });
    expect(allowed.blocked.find((e) => e.env === "INBOUND_MODEL")).toBeUndefined();
  });

  it("a deleted alias falls to the next still-set alias, which keeps the leg on that env", () => {
    const { data, sandy } = chainData({ inbound: "m2" });
    sandy.primary.chain[0] = { ...sandy.primary.chain[0], setEnv: "INBOUND_MODEL_LEGACY", afterUnpin: "m4" };
    const draft = { INBOUND_MODEL: UNPIN, SHARED_MODEL: "m3" };
    expect(resolve(data, draft).effectiveLeg(sandy.primary)).toBe("m4");
    expect(changesFor(data, draft).find((c) => c.env === "SHARED_MODEL").laneNames).toEqual(["Collections calls"]);
  });
});

describe("buildMigrationSet", () => {
  it("groups every env on the source model by its worst follower", () => {
    const data = makeData();
    const set = buildMigrationSet({ data, catalog: CATALOG, fromId: "m1", toId: "m2" });
    expect(set.eligible.map((e) => e.env)).toEqual(["PIN_REPORT"]);
    expect(set.shadow).toEqual([]);
    expect(set.approval.map((e) => e.env).sort()).toEqual(["MODEL_FLAGSHIP", "PIN_IB"]);
    expect(set.blocked).toEqual([]);
    const shared = set.approval.find((e) => e.env === "MODEL_FLAGSHIP");
    expect(shared.lanes.map((l) => l.id)).toEqual(["sms_intent", "sms_draft", "audit_deep"]);
    expect(shared.reasons).toEqual(["carries customer content", "locked: Bake-off"]);
    expect(set.approval.find((e) => e.env === "PIN_IB").reasons).toEqual(["unchecked after a switch"]);
  });

  it("a target the env cannot serve lands in blocked with the reason", () => {
    const data = makeData();
    const set = buildMigrationSet({ data, catalog: CATALOG, fromId: "m1", toId: "m3" });
    expect(set.blocked.map((e) => e.env).sort()).toEqual(["MODEL_FLAGSHIP", "PIN_IB"]);
    expect(set.blocked.every((e) => e.reasons.includes("different provider"))).toBe(true);
    // The report pin accepts OpenAI too, so it stays eligible.
    expect(set.eligible.map((e) => e.env)).toEqual(["PIN_REPORT"]);
  });

  it("a target the server only knows by id (empty caps) is blocked, not treated as universal", () => {
    const data = makeData();
    const catalog = { ...CATALOG, m8: { label: "gpt-4o-transcribe", provider: "openai", caps: [], status: "current" } };
    const set = buildMigrationSet({ data, catalog, fromId: "m1", toId: "m8" });
    expect(set.eligible).toEqual([]);
    expect(set.blocked.length).toBeGreaterThan(0);
    expect(set.blocked.find((e) => e.env === "PIN_REPORT").reasons).toContain("no text support");
  });

  it("an unset shared pin whose other follower sits on a different default needs review, not a bulk move", () => {
    const data = makeData();
    const report = data.lanes.find((l) => l.id === "report_copy");
    report.primary = { ...report.primary, selector: null, pinned: false, setEnv: null }; // PIN_REPORT unset, code default m1
    data.lanes.push({ id: "wdo_history", name: "WDO history", describe: "Prior history", area: "reports", continuity: "verified", inbound: false, lock: null, fanout: false, applies: "restart", primary: { model: "m3", selector: null, pinEnv: "PIN_REPORT", setEnv: null, pinned: false, unpinnedModel: "m3", accepts: { providers: ["anthropic", "openai"], cap: "text", deep: false }, live: false }, fallback: null, retry: null, also: [] });
    const set = buildMigrationSet({ data, catalog: CATALOG, fromId: "m1", toId: "m2" });
    expect(set.eligible.map((e) => e.env)).toEqual([]);
    const pin = set.approval.find((e) => e.env === "PIN_REPORT");
    expect(pin.reasons).toEqual(["also moves WDO history off GPT-5.6 Terra"]);
    expect(pin.collateral).toBeUndefined();
  });

  it("a leg the code hardcodes on the source model is blocked, not silently dropped", () => {
    const data = makeData();
    data.lanes.push({ id: "wdo_history", name: "WDO history", describe: "Prior history", area: "reports", continuity: "verified", inbound: false, lock: null, fanout: false, applies: "restart", primary: { model: "m3", selector: null, pinEnv: "PIN_WDO", setEnv: "PIN_WDO", pinned: true, unpinnedModel: "m3", accepts: text(["openai"]), live: false }, fallback: { model: "m1", selector: null, pinEnv: null, setEnv: null, pinned: false, unpinnedModel: "m1", accepts: text(["anthropic"]), live: false }, retry: null, also: [] });
    const set = buildMigrationSet({ data, catalog: CATALOG, fromId: "m1", toId: "m2" });
    expect(set.blocked).toContainEqual(expect.objectContaining({ env: null, kind: "fixed", label: "WDO history · backup", reasons: ["fixed in code"] }));
    expect(set.eligible.map((e) => e.env)).toEqual(["PIN_REPORT"]);
  });

  it("a judged lane on its own env is a shadow candidate; no source model → empty groups", () => {
    const data = makeData();
    data.lanes[1].inbound = false;
    data.lanes[1].primary = { ...data.lanes[1].primary, pinEnv: "PIN_SMS_DRAFT", pinned: true };
    const set = buildMigrationSet({ data, catalog: CATALOG, fromId: "m1", toId: "m2" });
    expect(set.shadow.map((e) => e.env)).toEqual(["PIN_SMS_DRAFT"]);
    expect(buildMigrationSet({ data, catalog: CATALOG, fromId: null, toId: "m2" })).toEqual({ eligible: [], shadow: [], approval: [], blocked: [] });
  });

  it("a target found through live search moves once its discovered entry joins the catalog", () => {
    const data = makeData();
    const found = { id: "m9", label: "Claude Next", provider: "anthropic" };
    const blind = buildMigrationSet({ data, catalog: CATALOG, fromId: "m1", toId: "m9" });
    expect(blind.eligible).toEqual([]);
    expect(blind.blocked.every((e) => e.reasons.includes("unknown model"))).toBe(true);
    const catalog = { ...CATALOG, m9: discoveredEntry(found, null, "text") };
    expect(catalog.m9).toMatchObject({ label: "Claude Next", provider: "anthropic", caps: ["text"], discovered: true });
    // A migration-set find is recorded for every modality its envs need.
    expect(discoveredEntry(found, null, ["vision", "text"]).caps).toEqual(["vision", "text"]);
    // An id the server already listed with unknown caps (running from an env
    // override) takes the picker's caps too; known caps are kept.
    const idOnly = { label: "m9", provider: "anthropic", caps: [], status: "current" };
    expect(discoveredEntry(found, idOnly, ["text"])).toMatchObject({ caps: ["text"], discovered: false });
    expect(discoveredEntry(found, { ...idOnly, caps: ["vision"] }, ["text"]).caps).toEqual(["vision"]);
    const set = buildMigrationSet({ data, catalog, fromId: "m1", toId: "m9" });
    expect(set.eligible.map((e) => e.env)).toEqual(["PIN_REPORT"]);
    expect(set.blocked).toEqual([]);
  });

  it("an unset per-lane env whose code default is the source still moves by setting it; a selector-fed leg moves through its selector", () => {
    const data = makeData();
    data.lanes.push({
      id: "lawn_writer", name: "Lawn writer", area: "reports", continuity: "verified", inbound: false, lock: null, fanout: false, applies: "restart",
      primary: { model: "m3", selector: null, pinEnv: "LAWN_WRITER_MODEL", pinned: false, unpinnedModel: "m3", accepts: { providers: ["openai"], cap: "text", deep: false }, live: false },
      fallback: null, retry: null, also: [],
    });
    // SMS intent's primary follows FLAGSHIP through an unset env pin (E-style).
    data.lanes[0].primary = { ...data.lanes[0].primary, pinEnv: "SMS_INTENT_MODEL" };
    const set = buildMigrationSet({ data, catalog: CATALOG, fromId: "m3", toId: "m4" });
    expect(set.eligible.map((e) => e.env)).toEqual(["LAWN_WRITER_MODEL"]);
    const flagship = buildMigrationSet({ data, catalog: CATALOG, fromId: "m1", toId: "m2" });
    expect(flagship.approval.map((e) => e.env).sort()).toEqual(["MODEL_FLAGSHIP", "PIN_IB"]);
    expect(flagship.approval.find((e) => e.env === "MODEL_FLAGSHIP").lanes.map((l) => l.id)).toContain("sms_intent");
  });

  it("registration-locked lanes are left out of a selector's migration entry", () => {
    const data = makeData();
    data.lanes[4].lock = { kind: "registration", label: "Registered agent", detail: "re-register to move it" };
    const set = buildMigrationSet({ data, catalog: CATALOG, fromId: "m1", toId: "m2" });
    const shared = set.approval.find((e) => e.env === "MODEL_FLAGSHIP");
    expect(shared.lanes.map((l) => l.id)).toEqual(["sms_intent", "sms_draft"]);
    expect(shared.reasons).toEqual(["carries customer content"]);
  });
});
