// @vitest-environment jsdom
// Product warnings on the visit screens follow the `tech_alerts` flag, which the server sends false for everyone. Each case is drawn
// twice: with the switch on the warning shows as it always did, with it off it is gone and what is not a warning stays.
import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProductWarningsProvider, VisitScreens, isPlanProblem, useProductWarnings, useRateWarning, useStepNote } from "./ProductWarnings";
import protocols from "../../../server/config/protocols.json";
import { lawnGrassNote } from "../../../server/config/grass-notes";
import LawnMixSheet from "./admin/LawnMixSheet";
import PestMixSheet from "./admin/PestMixSheet";
import ProtocolMixTable from "./admin/ProtocolMixTable";
import TreeShrubMixSheet from "./admin/TreeShrubMixSheet";
import YearUse from "./admin/YearUse";
import { LawnPlanWarnings } from "./schedule/LawnPlanChecks";
import LawnPlanTab from "./schedule/LawnPlanTab";
import { carefulRows } from "./schedule/stopBriefWarnings";
import { AddOnFacts } from "./admin/AreaAddOnFields";
import { isUnread, mixingOnly, withoutLimit } from "../lib/quiet-notes";
import AreaAddOnAmounts from "./tech/AreaAddOnAmounts";
import { CardNote } from "./tech/FastCompleteLawnSheet";
import { AppliedProductName } from "./tech/FullFormVisitParts";
import { TopchoiceLimitNotice } from "./tech/FastCompleteProductSizing";
import VisitProtocol from "./admin/VisitProtocol";
import { tankWarningsForRow } from "../lib/lawn-tank-warnings";
import { visitProductRates, visitProtocolForAsk } from "../lib/visit-product-rates";
import { JobCardGoverned, treeShrubCloseoutBlocksClient } from "../pages/admin/SchedulePage";

const flag = vi.hoisted(() => ({ on: false, asked: [] }));
vi.mock("../hooks/useFeatureFlag", async (original) => ({ ...(await original()), useFeatureFlag: (key) => { flag.asked.push(key); return flag.on; } }));

afterEach(cleanup);

const textWith = (value, node) => {
  const { container, unmount } = render(<ProductWarningsProvider value={value}>{node}</ProductWarningsProvider>);
  const text = container.textContent;
  unmount();
  return text;
};

const dose = (extra) => ({ dry: false, sqft: 8800, waterGal: 17.6, rate: null, reason: null, required: [], notes: [], skip: null, ...extra });
const micros = (extra, doseExtra) => ({ id: "m", name: "Micros", verdict: "ok", planned: { amount: 52.8, unit: "fl oz" }, lawnDose: dose({ rate: { ratePer1000: 6, unit: "fl oz", galPer1000: 2 }, ...doseExtra }), ...extra });
const lawn = (product) => <LawnMixSheet colors={{}} card={{ enabled: true, serviceLine: "lawn", serviceId: "v", products: [product], protocol: { procedure: null, addons: [] }, planBlocks: [] }} lawn={{}} />;
const pestRow = { product: "Taurus SC", productId: "t", perGallon: { amount: 0.4, unit: "fl oz" }, where: "Outside: foundation band", labelWarning: "Over the label rate" };
const HOUSE = protocols.pest.visits.find((visit) => visit.visit === 1).mixRates.map((row) => ({ ...row, productId: row.product, labelWarning: row.product === "Navigator SC" ? "Over the label rate" : undefined }));
const pest = (taurusYearly) => (
  <PestMixSheet colors={{}} picked={null} onPick={() => {}} card={{ enabled: true, serviceLine: "pest", serviceId: "v", products: HOUSE.map((row) => ({ id: row.productId, name: row.product, verdict: "ok" })), protocol: { procedure: { mixRates: HOUSE }, addons: [] }, pestSizing: { homeSqft: 2350, linearFtPerimeter: 220, taurusYearly } }}><p /></PestMixSheet>
);
const palm = { beds: { sqft: 1200, confirmed: true }, palms: { small: 1 }, palmsOnFile: null, palmSizes: [{ key: "small", label: "Small", hint: "8 ft", lb: 0.5 }], doses: [{ productId: "palm", basis: "palms", ifNeeded: false, lb: 4.5, scoops: 4.5, skip: "The last palm feeding was less than three months ago." }] };
const shrub = <TreeShrubMixSheet colors={{}} card={{ serviceId: "v", products: [{ id: "palm", name: "LESCO 8-0-12", verdict: "ok" }], protocol: { procedure: { fieldGuide: { products: {}, mixRates: [] } }, addons: [] }, treeShrubPlan: palm }}><p /></TreeShrubMixSheet>;
const planWith = (blocks) => ({ status: "approved", propertyGate: { blocks, warnings: [{ code: "rotation_repeat", message: "Same group as last time." }] }, protocol: { base: [], conditional: [] } });

const NOT_ON_BAHIA = "Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.";
// [what, the screen, the warning, what stays]
it.each([
  ["another product's wrong grass on a Bahia lawn", lawn(micros({ grassNote: NOT_ON_BAHIA })), NOT_ON_BAHIA, "Micros"],
  ["wrong grass on the lawn mix", lawn(micros({ grassNote: "Not for Bahia." })), "Not for Bahia.", "Micros"],
  ["an amount note on the lawn mix", lawn(micros({ amountNote: "Off the plan this month." })), "Off the plan this month.", "Micros"],
  ["how the label says to use it stays", lawn(micros({ grassNote: "Not for Bahia." }, { required: ["Water in today."] })), "Not for Bahia.", "Water in today."],
  ["why a lawn product is skipped", lawn(micros({ planned: null }, { skip: "An application limit is reached." })), "An application limit is reached.", "Micros"],
  ["over the label on the pest mix", pest({ eligible: true, eligibleHigh: true, count: 1 }), "Over the label rate", "Navigator"],
  ["Navigator left out for its yearly limit", pest({ eligible: false, count: 4 }), "yearly label limit reached", "Navigator"],
  ["palm spacing", shrub, "less than three months ago", "LESCO 8-0-12"],
  ["a yearly limit reached", <YearUse yearUse={{ text: "2 of 2 used", alert: "Yearly limit reached.", details: [] }} />, "Yearly limit reached.", "2 of 2 used"],
  ["a label warning in the protocol table", <ProtocolMixTable mixRates={[{ ...pestRow, sprayers: ["bg_1_gal"], epa: "1-1" }]} />, "Over the label rate", "0.4 fl oz"],
  ["an add-on's grass", <JobCardGoverned D={{}} governed={{ rate: "0.147 oz per 1,000 sq ft", rateNote: "The rate is St. Augustine only" }} />, "The rate is St. Augustine only", "0.147 oz per 1,000 sq ft"],
  ["TopChoice too soon", <><TopchoiceLimitNotice note="TopChoice went down here in May." /><p>Sheet</p></>, "TopChoice went down here in May.", "Sheet"],
  ["the Plan tab's blocks", <LawnPlanTab plan={planWith([{ code: "nitrogen_blackout", message: "Summer blackout." }])} loading={false} error="" onRefresh={() => {}} />, "Summer blackout.", "Nitrogen"],
  ["the Plan tab's rotation warning", <LawnPlanTab plan={planWith([])} loading={false} error="" onRefresh={() => {}} />, "Same group as last time.", "Nitrogen"],
])("%s", (_, screen, warning, stays) => {
  const on = textWith(true, screen), off = textWith(false, screen);
  expect(on).toContain(warning);
  expect(off).not.toContain(warning);
  expect(on).toContain(stays);
  expect(off).toContain(stays);
});

// The one wrong-grass line a visit shows (owner 2026-12-30). The note is the server's own, so its words cannot drift from the screen's.
it.each(["Celsius WG", "Blindside Herbicide"])("on a lawn recorded as Bahia, %s says so beside its amount with product warnings off", (name) => {
  const card = (grass) => lawn(micros({ name, grassNote: lawnGrassNote(name, grass) }));
  const off = textWith(false, card({ grassType: "bahia" }));
  expect(off).toContain(NOT_ON_BAHIA);
  expect(off).toMatch(/Add [\d.]+ /);
  expect(textWith(true, card({ grassType: "bahia" })).split(NOT_ON_BAHIA)).toHaveLength(2);
  expect(textWith(false, card({ grassType: "st_augustine", otherGrasses: ["bahiagrass"] }))).not.toMatch(/Bahia/);
});

it.each([[true, "Celsius WG", true], [true, "Atrazine 4L", false], [false, "Celsius WG", false]])("the full form, Bahia %s: %s says so: %s", (onBahia, name, says) => {
  expect(textWith(false, <AppliedProductName service={{}} product={{ productId: "p", name }} onBahia={onBahia} />).includes(NOT_ON_BAHIA)).toBe(says);
});

it("the lawn plan's own checks go, and a plan that is missing or another home's is still said", () => {
  const lines = (blocks) => <LawnPlanWarnings blocks={blocks} products={[]} plan={null} D={{}} />;
  const ban = [{ code: "nitrogen_blackout", message: "Summer blackout." }], gone = [{ code: "plan_unavailable", message: "The lawn plan could not be read." }];
  expect(textWith(true, lines(ban))).toContain("Summer blackout.");
  expect(textWith(false, lines(ban))).toBe("");
  expect(textWith(false, lines(gone))).toContain("The lawn plan could not be read.");
  const failed = <LawnPlanWarnings blocks={[]} products={[]} plan={{ error: "Offline", retry: () => {} }} D={{}} />;
  expect(textWith(false, failed)).toBe("The lawn plan did not load.Retry");
  expect(textWith(true, failed)).toBe("The lawn plan's warnings did not load.Retry");
});

it("the brief keeps the animals, the chemical sensitivity and a wet lawn, and drops rotation, a yearly limit and wrong grass", () => {
  const bits = [{ facts: { lawnPreSprayBrief: { alerts: [{ code: "celsius_annual_cap", text: "Celsius cap reached", severity: "warn" }, { code: "group11_rotation", text: "Group 11 twice", severity: "warn" }, { code: "overwatering", text: "Watered daily", severity: "warn" }, { code: "unlogged_recent_reservice", text: "No products on file", severity: "warn" }] } } }];
  const said = (options) => carefulRows(bits, options).map((row) => row.text).join(" | ");
  expect(said()).toMatch(/Celsius cap reached.*Group 11 twice.*Watered daily/);
  expect(said({ productWarnings: false })).toMatch(/^Watered daily \| No products on file$/);
});

it("the full tree & shrub form marks the yearly count and the summer blackout as product warnings, and nothing it asks for", () => {
  const blocks = treeShrubCloseoutBlocksClient({
    closeout: { ordinanceZone: "sarasota_venice", snapshotAppliedYtd: "5" }, productFlags: { hasNpFertilizer: true, missingActuals: [] }, service: { scheduledDate: "2026-07-10" },
  });
  const said = (limit) => blocks.filter((block) => Boolean(block.limit) === limit).map((block) => block.message);
  expect(said(true)).toEqual(["Snapshot applications YTD cannot exceed the quarterly program limit.", "N/P fertilizer is blocked for this ordinance zone from June 1 through September 30."]);
  expect(said(false)).toContain("Enter bed square footage.");
});

it("which sprayer and what to mix it with stay on a lawn row", () => {
  const off = { productWarnings: false }, said = (name) => tankWarningsForRow({ name }, [], off).join(" ");
  expect(said("Fusilade II")).toMatch(/Mix only with Recognition/);
  expect(said("Roundup QuikPro")).toMatch(/dedicated non-selective sprayer/);
  expect(tankWarningsForRow({ name: "Vendra II" }).join(" ")).toMatch(/no St. Augustine lawn use/);
  expect(said("Vendra II")).toBe("");
});

it("the mosquito visit's note of what went down too recently goes, and its safety rules stay", () => {
  const procedure = { name: "Mosquito", source: "", title: "", visitNotes: [], steps: [], conditional: [], notes: [], rotationNote: "Bifenthrin went down here on Mar 4.", safety: ["Bifenthrin went down here on Mar 4.", "Stop when the wind is over 15 mph."] };
  const tab = <VisitProtocol card={{ protocol: { procedure, addons: [] }, products: [] }} D={{}} />;
  expect(textWith(true, tab)).toMatch(/Bifenthrin went down here.*Stop when the wind/);
  expect(textWith(false, tab)).toMatch(/Stop when the wind/);
  expect(textWith(false, tab)).not.toMatch(/Bifenthrin/);
});

it("a picked rate keeps when it may be used and drops the yearly count", () => {
  const Says = ({ note }) => String(useStepNote()(note));
  expect(textWith(true, <Says note="Not for sedge. This is the last Certainty this year." />)).toBe("Not for sedge. This is the last Certainty this year.");
  expect(textWith(false, <Says note="Not for sedge. This is the last Certainty this year." />)).toBe("Not for sedge.");
  expect(textWith(false, <Says note="Heavy infestations only." />)).toBe("Heavy infestations only.");
  expect(textWith(false, <Says note="High: twice a year at most, or once with two Low." />)).toBe("");
});

it("a rate's sprayer check stays on the screen and in what Ask Waves is sent, and its label warning goes from both", () => {
  const card = { enabled: true, products: [{ id: "t", name: "Taurus SC", verdict: "ok", amountNote: "Off the plan." }], protocol: { procedure: { mixRates: [{ ...pestRow, sprayers: ["bg_1_gal"], calibrationWarnings: ["Truck Rig is not allowed."] }] }, addons: [] } };
  const Says = () => String(useRateWarning()(visitProductRates(card.protocol, card.products[0])[0]));
  expect(textWith(true, <Says />)).toBe("Over the label rate · Truck Rig is not allowed.");
  expect(textWith(false, <Says />)).toBe("Truck Rig is not allowed.");
  expect(JSON.stringify(visitProtocolForAsk(card))).toMatch(/Over the label rate.*Off the plan/);
  const sent = JSON.stringify(visitProtocolForAsk(card, false, null, false));
  expect(sent).toMatch(/Truck Rig is not allowed/);
  expect(sent).not.toMatch(/Over the label rate|Off the plan/);
});

it("an add-on with no product on file still says so, and a rate for another grass is only asked for", () => {
  const governed = { productName: "Celsius WG", productNote: "Celsius WG is not in the catalog.", withheld: "The rate is for St. Augustine only and the grass on the estimate is not." };
  const own = { key: "area_addon_weeds", governed };
  const sheet = (props) => <AreaAddOnAmounts own={{ ...own, governed: { ...governed, ...props } }} active={[{ productId: "c", name: "Celsius WG", product: { id: "c", name: "Celsius WG" } }]} rateOf={() => ({})} onChange={() => {}} />;
  expect(textWith(true, sheet({ productId: "c" }))).toMatch(/not in the catalog.*St. Augustine only.*Enter the rate you used/);
  expect(textWith(false, sheet({ productId: "c" }))).toMatch(/not in the catalog/);
  expect(textWith(false, sheet({ productId: "c" }))).not.toMatch(/St. Augustine only/);
  expect(textWith(false, sheet({ productId: "c", withheld: "The label rate is not verified yet." }))).toMatch(/not verified yet. Enter the rate you used/);
});

it("a take-all suggestion keeps where it may go and drops the yearly limit", () => {
  const LIMIT = "Head has had its two for the year. You can still complete. The office gets an alert.";
  const note = <CardNote note={`Take-all area on file: Front, Side. ${LIMIT}`} />;
  expect(textWith(true, note)).toBe(`Take-all area on file: Front, Side. ${LIMIT}`);
  expect(textWith(false, note)).toBe("Take-all area on file: Front, Side.");
  const NONE = "Take-all is treated on known trouble areas only. None is on file for this lawn.";
  expect(textWith(false, <CardNote note={NONE} />)).toBe(NONE);
  expect(textWith(false, <CardNote note={LIMIT} />)).toBe("");
  expect(textWith(false, <CardNote note="Leave the surfactant out if it is 90°F or hotter. The yearly weed-spray limit is reached for this lawn." />)).toBe("Leave the surfactant out if it is 90°F or hotter.");
  const UNREAD = "The weed-spray limits could not be checked. Use Other product for what you sprayed.";
  expect(textWith(false, <CardNote note={UNREAD} />)).toBe(UNREAD);
});

it("what Ask Waves is sent drops the yearly count on a picked rate", () => {
  const card = { enabled: true, products: [{ id: "t", name: "Taurus SC", verdict: "ok" }], protocol: { procedure: { mixRates: [{ ...pestRow, labelWarning: null, sprayers: ["bg_1_gal"], tankSteps: { 1: [0.4, 0.6, 0.8] }, highNote: "High: twice a year at most, or once with two Low." }] }, addons: [] } };
  const sent = (on) => JSON.stringify(visitProtocolForAsk(card, false, null, on));
  expect(sent(true)).toMatch(/twice a year/);
  expect(sent(false)).not.toMatch(/twice a year/);
});

it("a re-service weed mix and an attached add-on follow the switch too", () => {
  const governed = { productName: "Celsius WG", productId: "c", withheld: "The rate is for St. Augustine only and the grass on the estimate is not." };
  const facts = <AddOnFacts addOn={{ governed }} chemical colors={{}} />;
  expect(textWith(true, facts)).toBe(`Rate not filled in. ${governed.withheld} Enter the rate from the label.`);
  expect(textWith(false, facts)).toBe("Rate not filled in. Enter the rate from the label.");
  expect(textWith(false, <AddOnFacts addOn={{ governed: { ...governed, withheld: "The label rate is not verified yet." } }} chemical colors={{}} />)).toMatch(/not verified yet/);
  expect(withoutLimit("Celsius yearly limit reached; Blindside is used in its place.")).toBe("");
});

it("a yearly limit that could not be read is still said, and grass notes keep only what a product may be mixed with", () => {
  const year = <YearUse yearUse={{ text: "2 of 2 used", alert: "Yearly limit reached. Yearly limit could not be checked.", details: [] }} />;
  expect(textWith(true, year)).toMatch(/Yearly limit reached/);
  expect(textWith(false, year)).toBe("2 of 2 used. Yearly limit could not be checked.");
  expect(mixingOnly("On Bahia, do not mix it with Celsius.")).toBe("On Bahia, do not mix it with Celsius.");
  expect(mixingOnly("Only mixed with Recognition. Not on ProVista, Captiva or Seville St. Augustine.")).toBe("Only mixed with Recognition.");
  expect(mixingOnly("Not on Bermuda. Use the Celsius mix.")).toBe("");
});

it("a check that did not run is still said wherever its warning would stand", () => {
  const skip = "The last palm feeding could not be read.";
  const palms = { ...palm, doses: [{ ...palm.doses[0], skip }] };
  const screens = [
    [<TopchoiceLimitNotice note="TopChoice auto-fill skipped: 12-month history is unavailable." />, "12-month history is unavailable"],
    [<TreeShrubMixSheet colors={{}} card={{ serviceId: "v", products: [{ id: "palm", name: "LESCO 8-0-12", verdict: "ok" }], protocol: { procedure: { fieldGuide: { products: {}, mixRates: [] } }, addons: [] }, treeShrubPlan: palms }}><p /></TreeShrubMixSheet>, skip],
    [pest(null), "Skip Navigator and Taurus: yearly count unavailable."],
  ];
  for (const [screen, unread] of screens) expect(textWith(false, screen)).toContain(unread);
  expect(["Merit 2F: bed area needed to check the yearly limit.", "Merit 2F: enter the amount in fl oz so the yearly limit can be checked.", "IRAC 4A rotation check unavailable — verify before applying", "Merit 2F left this year: 3 fl oz of 10 (2 earlier applications not counted)"].every(isUnread)).toBe(true);
  expect(["Yearly limit reached.", "Merit 2F: 2 applications already made this year. The label allows 2.", "IRAC 4A last used Dec 2", "Summer blackout."].some(isUnread)).toBe(false);
});

it("beside an amount, the weather and a number not on file stay and the plan's block goes", () => {
  expect(textWith(false, lawn(micros({ amountNote: "Plan blocked, see the plan blocks · No carrier rate on file · Spray check: Wind 14 mph" })))).toMatch(/No carrier rate on file · Spray check: Wind 14 mph/);
  expect(textWith(false, lawn(micros({ amountNote: "Plan blocked, see the plan blocks · No carrier rate on file" })))).not.toMatch(/Plan blocked/);
  for (const note of ["SedgeHammer+ already includes surfactant — do not add extra nonionic surfactant (13.5 g packet in 1 gal covers 1,000 sq ft).", "Fusilade II on Zoysiagrass: can injure Zoysia if used alone — use only per Syngenta FIFRA 2(ee) Recognition + Fusilade II bermuda-suppression rules (keep 2(ee) on hand)."]) expect(mixingOnly(note)).toBe(note);
});

it("the brief and the sheets keep what a product may be mixed with on this grass", () => {
  const bits = [{ facts: { labelGrassWarnings: { heading: "Bahia on file", lines: ["Do not spray Celsius WG on Bahiagrass. Certainty: never mix with Celsius on Bahia."] } } }];
  expect(carefulRows(bits, { productWarnings: false }).map((row) => row.text)).toEqual(["Bahia on file\nCertainty: never mix with Celsius on Bahia."]);
  expect(mixingOnly("Dismiss: apply under 85°F only.")).toBe("Dismiss: apply under 85°F only.");
  const FUSILADE = "Fusilade II: on St. Augustine, use ONLY tank-mixed with Recognition on eligible cultivars (never alone on St. Augustine; never on ProVista, Captiva, or Seville).";
  expect(mixingOnly(FUSILADE)).toBe(FUSILADE);
  expect(textWith(false, lawn(micros({ grassNote: "Only mixed with Recognition. Not on ProVista, Captiva or Seville St. Augustine." })))).toMatch(/Only mixed with Recognition\.(?! Not)/);
  const unknown = [{ facts: { labelGrassWarnings: { heading: "Grass type not confirmed on file", lines: ["Do not spray Atrazine."] } } }];
  expect(carefulRows(unknown, { productWarnings: false }).map((row) => row.text)).toEqual(["Grass type not confirmed on file"]);
  expect(isPlanProblem({ code: "lawn_v13_annual_limit", message: "Celsius WG: application limits could not be read." })).toBe(true);
  expect(mixingOnly("Celsius WG: NOT labeled for Bahiagrass and kills carpetgrass.")).toBe("");
});

it("a lawn plan notice about something missing or how to mix is no product warning", () => {
  expect(["lawn_v13_plan_cadence_unknown", "lawn_v13_apply_alone", "lawn_property_unresolved", "approvals_unavailable"].every((code) => isPlanProblem({ code }))).toBe(true);
  expect(["nitrogen_blackout", "lawn_v13_annual_limit", "off_protocol_product", "high_rate_application"].some((code) => isPlanProblem({ code }))).toBe(false);
});

it("the visit screens follow the switch and nothing else; every other page shows the warnings", () => {
  const Says = () => String(useProductWarnings());
  const says = (node) => { const { container, unmount } = render(node); const text = container.textContent; unmount(); return text; };
  flag.on = false;
  expect(says(<VisitScreens><Says /></VisitScreens>)).toBe("false");
  flag.on = true;
  expect(says(<VisitScreens><Says /></VisitScreens>)).toBe("true");
  expect(new Set(flag.asked)).toEqual(new Set(["tech_alerts"]));
  expect(says(<Says />)).toBe("true");
});
