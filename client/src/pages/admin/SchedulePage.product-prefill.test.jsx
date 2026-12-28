import { describe, expect, it } from "vitest";

import {
  isAdjuvantProduct,
  isPerBasisUnit,
  resolveRatePrefill,
} from "../../lib/product-rate-prefill";
import { pestTanks } from "../../lib/pest-tanks";
import {
  isPestDefaultMixVisit,
  pestDefaultMixSelections,
} from "../../lib/pest-default-mix";
import {
  PRODUCT_DESCRIPTIONS,
  TRACK_SAFETY_RULES,
  catalogUnitOption,
  allowedTargetLinesForServiceType,
  allowedTargetLinesForVisit,
  ALL_TARGET_LINES,
  defaultApplicationMethod,
  derivedTotalAmount,
  filterLabelTargetsForLine,
  labelTargetLines,
  MAX_LABEL_TARGET_PREFILL,
  productControlsTargets,
  productTargetsNutrition,
} from "./SchedulePage.jsx";

// Every distinct products_catalog.target_pests value in prod on 2026-08-01,
// UNIONED with every value the seed migrations write — a target can be seeded
// without showing up in the prod snapshot (Talpirid's "Moles" is active on any
// database built from the repo migrations, but absent from prod's catalog).
// Classification fails CLOSED — an unclassified target prefills nowhere — so
// this fixture is the tripwire: add a target the patterns don't recognize and
// this test fails instead of the prefill quietly going empty in the field.
const CATALOG_TARGETS = [
  // Written by migration 20261224130000.
  "Dandelion", "Plantain", "Oxalis", "Matchweed", "Pennywort",
  "Oleander caterpillar", "Aedes mosquitoes", "Culex mosquitoes", "White clover", "Common chickweed", "Annual bluegrass (Poa annua)",
  "Crabgrass (pre-emergent)", "Take-all patch", "Gray leaf spot", "Florida pusley", "Virginia buttonweed", "Mealybugs", "Soft scale",
  "Aedes mosquitoes", "Aedes mosquitoes (container breeders)", "American cockroach",
  "American cockroaches", "Annual bluegrass (Poa annua)", "annual grassy weeds",
  "Anthracnose", "ants", "Ants", "Aphids", "Armyworms", "Bed bugs",
  "Big-headed ants", "Billbugs", "Broad mites", "broadleaf weeds", "Brown patch",
  "Brown patch / large patch", "Brown-banded cockroach", "Calcium deficiency",
  "Carpenter ants", "Caterpillars", "centipedes", "Chamberbitter", "Chickweed",
  "Chilli thrips", "Chinch bugs", "Clover", "cockroaches", "Cockroaches",
  "Color & density", "Crabgrass", "Crabgrass (pre-emergent)", "Crazy ants",
  "Crickets", "Culex mosquitoes", "Darkling beetles", "Deep green color",
  "Dollar spot", "Dollarweed", "Doveweed", "Drain flies", "drywood termites",
  "Drywood termites", "Earwigs", "Fairy ring", "Fall armyworms", "Ficus whitefly",
  "Fire ants", "fleas", "Fleas", "Flies", "Florida pusley", "Formosan termites",
  "Foxtail", "German cockroach", "German cockroaches", "Ghost ants", "Goosegrass",
  "Goosegrass (pre-emergent)", "Gray leaf spot", "Green kyllinga", "House flies",
  "House mice", "Iron chlorosis (yellowing turf)", "Kyllinga", "Large patch",
  "Leaf spot", "Leafminers", "Mealybugs", "Mole crickets", "moles",
  "mosquito larvae", "Mosquito larvae", "Mosquito larvae (standing water)",
  "mosquitoes", "Mosquitoes", "Nitrogen green-up", "Norway rats", "Nuisance ants",
  "Oriental cockroach", "Pantry moths & beetles", "Paper wasps", "Pharaoh ants",
  "Poa annua", "Potassium deficiency", "Potassium root support", "Purple nutsedge",
  "Pythium blight", "Rice flatsedge", "roaches", "Roof rats",
  "Root strength & stress tolerance", "Rugose spiraling whitefly", "Scale insects",
  "Scorpions", "silverfish", "Silverfish", "Smokybrown cockroaches", "Sod webworms",
  "Soft scale insects", "Southern chinch bugs", "Spider mites", "spiders",
  "Spiders", "Spurge", "subterranean termites", "Subterranean termites",
  "Summer patch", "Take-all root rot", "Tawny mole crickets", "ticks", "Ticks",
  "Torpedograss", "Tropical sod webworms", "turf disease",
  "Twospotted spider mites", "Virginia buttonweed", "Wasps", "White grubs",
  "White-footed ants", "Whiteflies", "Widow spiders", "Wolf spiders", "Wood borers",
  "Wood decay fungi", "Wood-boring beetles", "Wood-destroying beetles",
  "Yellow nutsedge",
  // Added by 20260801300000, which fills the products that carried no targets.
  "Bahiagrass", "Lawn burweed", "Palm bud rot (Phytophthora)",
  "Lethal bronzing (palm) — preventive", "Lethal yellowing (palm) — preventive",
  "Pythium blight", "Pythium damping-off", "Wood-decay fungi",
  "Yellow tuft (downy mildew)",
  // Added by 20260807200000, which fills the lawn products the dedupe left
  // empty (nutrition goals use the PLAIN forms — the "(palms)" variants
  // classify onto tree & shrub only, and these are turf fertilizers).
  "Balanced feeding", "Micronutrient deficiency", "Slow-release feeding",
  "Magnesium deficiency", "Manganese deficiency",
  "Root strength & winter hardiness", "Starter root support (new plantings)",
  // Trifloxysulfuron labels (Monument, Recognition) claim torpedograss
  // SUPPRESSION, not control — the chip says so, because it is a
  // customer-facing treatment claim.
  "Torpedograss (suppression)",
  // Turf algae: the only turfgrass claim the copper fungicides carry, also on
  // the K-Phite and (commercial-site) chlorothalonil labels.
  "Turf algae",
  // Bed/hardscape work done on a lawn visit — the honest vocabulary
  // 20260801300000 said didn't exist yet for non-selective and bed-only
  // herbicides.
  "Landscape bed weeds (pre-emergent)", "Bed & border grassy weeds",
  "Non-selective weed control (spot treatment)",
  "Driveway & sidewalk crack weeds",
  // Cytogro (cytokinin biostimulant, EPA 90022-1) — turf section on label.
  "Turf root development & nutrient uptake",
  // Talstar P's spider list, written by 20260830000020 (owner 2026-08-29).
  "Orb-weaver spiders", "Jumping spiders",
];

describe("defaultApplicationMethod", () => {
  it("routes liquid fertilizers to broadcast spray, not granular", () => {
    expect(
      defaultApplicationMethod(
        { name: "LESCO K-Flow 0-0-25", category: "fertilizer", rate_unit: "fl_oz" },
        "lawn_care",
      ),
    ).toBe("broadcast_spray");
    expect(
      defaultApplicationMethod(
        {
          name: "LESCO Green Flo 6-0-0 10% Ca Turfgrass Liquid Fertilizer",
          category: "Fertilizer",
        },
        "lawn_care",
      ),
    ).toBe("broadcast_spray");
  });

  it("keeps granular fertilizers on granular broadcast", () => {
    expect(
      defaultApplicationMethod(
        {
          name: "LESCO 24-0-11 75% PolyPlus OPTI 3% Fe 1% Mn AS Turfgrass Granular Fertilizer",
          category: "Fertilizer",
          rate_unit: "lb",
        },
        "lawn_care",
      ),
    ).toBe("granular_broadcast");
  });

  it("still routes baits to bait placement", () => {
    expect(
      defaultApplicationMethod(
        { name: "Advion Cockroach Gel Bait", category: "bait" },
        "pest_control",
      ),
    ).toBe("bait_placement");
  });
});

describe("derivedTotalAmount", () => {
  it("computes rate × sqft / 1,000 in the rate's unit", () => {
    expect(derivedTotalAmount(3, 4000)).toBe(12);
    expect(derivedTotalAmount("3.0000", "4000")).toBe(12);
    expect(derivedTotalAmount(0.5, 5500)).toBe(2.75);
  });

  it("stays blank when either side is missing or unusable", () => {
    expect(derivedTotalAmount("", 4000)).toBe("");
    expect(derivedTotalAmount(3, "")).toBe("");
    expect(derivedTotalAmount(0, 4000)).toBe("");
    expect(derivedTotalAmount("abc", 4000)).toBe("");
  });
});

describe("productControlsTargets", () => {
  it("hides targets for adjuvants, soil products, and growth regulators", () => {
    expect(productControlsTargets({ category: "Adjuvant" })).toBe(false);
    expect(productControlsTargets({ category: "soil_surfactant" })).toBe(false);
    expect(productControlsTargets({ category: "Plant Growth Regulator" })).toBe(false);
  });

  it("keeps targets for fertilizers — they collect nutrition goals", () => {
    expect(productControlsTargets({ category: "fertilizer" })).toBe(true);
    expect(productControlsTargets({ category: "Micronutrient Fertilizer" })).toBe(true);
  });

  it("keeps targets for pest/weed/disease control products and unknown rows", () => {
    expect(productControlsTargets({ category: "insecticide" })).toBe(true);
    expect(productControlsTargets({ category: "herbicide" })).toBe(true);
    expect(productControlsTargets({ category: "termiticide" })).toBe(true);
    expect(productControlsTargets({ category: "" })).toBe(true);
    expect(productControlsTargets(undefined)).toBe(true);
  });
});

describe("allowedTargetLinesForServiceType", () => {
  it("classifies single-line service names", () => {
    expect(allowedTargetLinesForServiceType("Quarterly Pest Control")).toEqual(
      new Set(["pest"]),
    );
    expect(allowedTargetLinesForServiceType("Lawn Care Program")).toEqual(
      new Set(["lawn"]),
    );
    expect(allowedTargetLinesForServiceType("Tree & Shrub Care")).toEqual(
      new Set(["tree_shrub"]),
    );
  });

  it("keeps BOTH lines for a combined visit's raw name", () => {
    expect(allowedTargetLinesForServiceType("Lawn + Tree & Shrub")).toEqual(
      new Set(["lawn", "tree_shrub"]),
    );
    // Pest-primary combined names classify pest but keep the termite line.
    expect(
      allowedTargetLinesForServiceType("Quarterly Pest + Termite Bait Station"),
    ).toEqual(new Set(["pest", "termite"]));
  });

  it("mirrors the classifier's exclusions", () => {
    // "Tree Line Mosquito Treatment" is mosquito work, not tree & shrub.
    expect(
      allowedTargetLinesForServiceType("Tree Line Mosquito Treatment"),
    ).toEqual(new Set(["mosquito"]));
    // "Palmetto" is a roach, never palm work.
    expect(
      allowedTargetLinesForServiceType("Palmetto Roach Knockdown"),
    ).toEqual(new Set(["pest"]));
  });
});

describe("allowedTargetLinesForVisit", () => {
  it("unions a scheduled add-on's line into the visit's set", () => {
    // A quarterly pest visit with a mosquito add-on really does treat for
    // mosquitoes — In2Care must keep its targets there (codex P2 r2).
    expect(
      allowedTargetLinesForVisit({
        serviceType: "Quarterly Pest Control",
        extraServiceTypes: ["One-Time Mosquito Treatment"],
      }),
    ).toEqual(new Set(["pest", "mosquito"]));
    // serviceAddons objects work too — the week/month payloads carry both.
    expect(
      allowedTargetLinesForVisit({
        serviceType: "Quarterly Pest Control",
        serviceAddons: [{ serviceName: "Lawn Care Program" }],
      }),
    ).toEqual(new Set(["pest", "lawn"]));
  });

  it("still prefers the raw name over the normalized one", () => {
    expect(
      allowedTargetLinesForVisit({
        serviceType: "Tree & Shrub Care", // week view's normalized value
        serviceTypeRaw: "Lawn + Tree & Shrub",
      }),
    ).toEqual(new Set(["lawn", "tree_shrub"]));
  });

  it("tolerates a bare row with no add-on fields", () => {
    expect(allowedTargetLinesForVisit({ serviceType: "Lawn Care Program" })).toEqual(
      new Set(["lawn"]),
    );
    expect(allowedTargetLinesForVisit({})).toEqual(
      allowedTargetLinesForServiceType(undefined),
    );
  });
});

describe("PRODUCT_DESCRIPTIONS — SpeedZone", () => {
  // This description is shown to whoever is choosing the product. It read
  // "kills broadleaf weeds without harming St. Augustine", which the label
  // flatly contradicts: it is prohibited on Floratam and Bitterblue, the
  // dominant cultivars in this service area. A reassuring description at the
  // point of selection outranks a warning somewhere else in the UI.
  const speedzone = Object.entries(PRODUCT_DESCRIPTIONS)
    .filter(([k]) => /speedzone/i.test(k))
    .map(([, v]) => v);

  it("has a description for every SpeedZone key", () => {
    expect(speedzone.length).toBeGreaterThanOrEqual(2);
  });

  it("never claims SpeedZone is harmless to St. Augustine", () => {
    const reassuring = speedzone.filter((d) => /without harming/i.test(d));
    expect(reassuring).toEqual([]);
  });

  it("keeps SpeedZone off all St. Augustine and Southern off until the variety is confirmed, and gives the temperature window", () => {
    speedzone.forEach((d) => {
      expect(d).toMatch(/NOT for (any St\. Augustine|St\. Augustine unless the variety is confirmed)/i);
      expect(d.replace(/\\u00b0/g, "°")).toMatch(/50-85\s*°?F/);
    });
  });
});

describe("TRACK_SAFETY_RULES — SpeedZone heat limit", () => {
  // The label prohibits broadcast above 85°F ("Do not broadcast apply this
  // product when ambient temperatures are below 50°F or above 85°F"). These
  // strings are what a technician reads in the Protocol Reference tab, and
  // they were left at 90°F when the gates moved — a band the label forbids but
  // the copy still appeared to allow.
  const rules = Object.entries(TRACK_SAFETY_RULES);
  const isStAugustine = (track) => /st_aug/i.test(track);
  // The other grasses keep the temperature window; St. Augustine has the ban instead.
  const windowRules = rules.filter(([track]) => !isStAugustine(track));

  it("never shows a SpeedZone limit other than 85°F", () => {
    const wrong = windowRules.flatMap(([track, list]) =>
      list
        .filter((r) => /speedzone/i.test(r))
        .filter((r) => !/85\s*°?F/.test(r.replace(/\\u00b0/g, "°")))
        .map((r) => `${track}: ${r}`),
    );
    expect(wrong).toEqual([]);
  });

  it("states the LOWER bound too — the label prohibits both ends", () => {
    // "Do not broadcast apply this product when ambient temperatures are
    // below 50°F or above 85°F". Recording only the ceiling left the field
    // sources authorizing cold-weather applications the label forbids.
    const missingFloor = windowRules
      .flatMap(([track, list]) => list.filter((r) => /speedzone/i.test(r)).map((r) => [track, r]))
      .filter(([, r]) => !/50/.test(r))
      .map(([track, r]) => `${track}: ${r}`);
    expect(missingFloor).toEqual([]);
  });

  it("bans SpeedZone outright on St. Augustine tracks (owner 2026-12-22)", () => {
    const saTracks = rules.filter(([track]) => isStAugustine(track));
    expect(saTracks).toHaveLength(3);
    for (const [, list] of saTracks) {
      expect(list.filter((r) => /speedzone/i.test(r))).toEqual(["No SpeedZone on any St. Augustine lawn (Waves rule)"]);
    }
  });

  it("warns on every turf track, not just St. Augustine", () => {
    // The 85°F broadcast ceiling is product-wide, not a St. Augustine-only
    // rule, so bermuda and zoysia need it too.
    const missing = rules
      .filter(([, list]) => !list.some((r) => /speedzone/i.test(r)))
      .map(([track]) => track);
    expect(missing).toEqual([]);
  });
});

describe("labelTargetLines", () => {
  it("classifies every target in the live catalog", () => {
    const unclassified = CATALOG_TARGETS.filter((t) => labelTargetLines(t).length === 0);
    expect(unclassified).toEqual([]);
  });

  it("reads cutworms as a lawn pest, so Asenra opens on the three caterpillars its opening rate controls", () => {
    const targets = ["Fall armyworms", "Tropical sod webworms", "Cutworms", "White grubs"];
    expect(filterLabelTargetsForLine(targets, lines("Lawn Care")).slice(0, 3)).toEqual(targets.slice(0, 3));
  });

  it("keeps the oleander caterpillar off a lawn visit", () => {
    const targets = ["Oleander caterpillar", "Armyworms", "Sod webworms"];
    expect(filterLabelTargetsForLine(targets, lines("Lawn Care"))).toEqual(["Armyworms", "Sod webworms"]);
    expect(filterLabelTargetsForLine(targets, lines("Tree & Shrub Care"))).toEqual(["Oleander caterpillar"]);
    expect(labelTargetLines("Caterpillars")).toEqual(["tree_shrub", "lawn"]);
  });

  it("fails closed on a target no pattern recognizes", () => {
    // The old behaviour passed these on EVERY line, which is how a pest visit
    // ended up prefilling "Chickweed" after its real weeds were filtered out.
    expect(labelTargetLines("Glyptotendipes paripes")).toEqual([]);
    expect(filterLabelTargetsForLine(["Glyptotendipes paripes"], lines("Quarterly Pest Control")))
      .toEqual([]);
  });

  it("keeps lawn weeds and turf diseases off a pest visit", () => {
    // Every one of these used to fail open.
    const wasFailOpen = [
      "Chickweed",
      "Foxtail",
      "Rice flatsedge",
      "Anthracnose",
      "Summer patch",
      "Leaf spot",
    ];
    wasFailOpen.forEach((t) => expect(labelTargetLines(t)).toEqual(["lawn"]));
    expect(filterLabelTargetsForLine(wasFailOpen, lines("Quarterly Pest Control"))).toEqual([]);
    // SpeedZone Southern on a pest visit now prefills nothing at all, rather
    // than dropping its three real weeds and keeping the unrecognized one.
    expect(
      filterLabelTargetsForLine(
        ["Dollarweed", "Clover", "Spurge", "Chickweed"],
        lines("Quarterly Pest Control"),
      ),
    ).toEqual([]);
  });

  it("still distinguishes ornamental leaf spot from the turf one", () => {
    expect(labelTargetLines("Fungal leaf spot")).toEqual(["tree_shrub"]);
    expect(labelTargetLines("Gray leaf spot")).toEqual(["lawn"]);
    expect(labelTargetLines("Leaf spot")).toEqual(["lawn"]);
  });

  it("passes nutrition goals on every line", () => {
    // A fertilizer gets applied to turf and to palms alike.
    ["Nitrogen green-up", "Potassium deficiency", "Color & density"].forEach((t) =>
      expect(labelTargetLines(t)).toEqual(ALL_TARGET_LINES),
    );
    // But an explicitly turf-worded goal stays on the lawn line.
    expect(labelTargetLines("Iron chlorosis (yellowing turf)")).toEqual(["lawn"]);
  });

  it("reads darkling beetles as a structural pest", () => {
    // Elector PSP carries it next to house flies.
    expect(labelTargetLines("Darkling beetles")).toEqual(["pest"]);
  });

  it("passes bed-work targets on lawn AND tree & shrub visits", () => {
    // The quarterly T&S protocol applies Snapshot for bed pre-emergence, and
    // the bed-only herbicides ride both visit types. These strings contain
    // "weeds", so without the bed check first the turf pattern would claim
    // them lawn-only and a T&S completion would prefill nothing (codex P2 r1
    // on the 20260807200000 fills).
    [
      "Landscape bed weeds (pre-emergent)",
      "Bed & border grassy weeds",
      "Non-selective weed control (spot treatment)",
      "Driveway & sidewalk crack weeds",
    ].forEach((t) => expect(labelTargetLines(t)).toEqual(["lawn", "tree_shrub"]));
    // Snapshot on a T&S visit keeps its bed chip while the turf-specific
    // weeds stay off that line.
    expect(
      filterLabelTargetsForLine(
        ["Landscape bed weeds (pre-emergent)", "Chamberbitter", "Spurge"],
        lines("Tree & Shrub Care"),
      ),
    ).toEqual(["Landscape bed weeds (pre-emergent)"]);
  });

  it("NEVER prefills a target nothing controls", () => {
    // UF/IFAS: Ganoderma butt rot has no chemical control and Thielaviopsis
    // trunk rot has no prevention or cure. A chip on a completed visit reads
    // as "this product treated it", so these must never fill automatically —
    // on ANY line, and even if someone adds them to a product's catalog row.
    ["Ganoderma butt rot", "Ganoderma zonatum", "Thielaviopsis trunk rot"].forEach((t) =>
      expect(labelTargetLines(t)).toEqual([]),
    );
    ALL_TARGET_LINES.forEach((line) =>
      expect(
        filterLabelTargetsForLine(
          ["Ganoderma butt rot", "Palm leaf spot"],
          new Set([line]),
        ),
      ).not.toContain("Ganoderma butt rot"),
    );
  });

  it("files palm diseases as tree & shrub, not turf", () => {
    // The lawn pattern claims a bare "leaf spot", so without an ornamental
    // check first "Palm leaf spot" would file as turf.
    [
      "Palm leaf spot",
      "Palm bud rot (Phytophthora)",
      "Lethal bronzing (palm) — preventive",
      "Lethal yellowing (palm) — preventive",
      "Fusarium wilt (palm)",
    ].forEach((t) => expect(labelTargetLines(t)).toEqual(["tree_shrub"]));
    // The turf oomycete targets we actually write keep their own wording and
    // stay on the lawn line. "Pythium root rot" is deliberately absent from
    // our vocabulary — no product carries it and nothing writes it, so there
    // is no line to assign it to. See the migration header for why it is not a
    // turf claim on Banol or Subdue Maxx.
    expect(labelTargetLines("Pythium blight")).toEqual(["lawn"]);
    expect(labelTargetLines("Pythium damping-off")).toEqual(["lawn"]);
    // Yellow tuft is a TURF disease that the Subdue Maxx turf directions spell
    // "Yellow tuft (downy mildew)". A generic downy-mildew ornamental rule
    // would steal it off lawn visits, so there isn't one.
    expect(labelTargetLines("Yellow tuft (downy mildew)")).toEqual(["lawn"]);
    expect(labelTargetLines("Yellow tuft")).toEqual(["lawn"]);
    // A palm visit gets the palm disease; a lawn visit gets none of it.
    expect(
      filterLabelTargetsForLine(
        ["Lethal bronzing (palm) — preventive"],
        lines("Tree & Shrub Care"),
      ),
    ).toEqual(["Lethal bronzing (palm) — preventive"]);
    expect(
      filterLabelTargetsForLine(
        ["Lethal bronzing (palm) — preventive"],
        lines("Lawn Care Program"),
      ),
    ).toEqual([]);
  });

  it("classifies the weeds and WDO wording the fill migration introduces", () => {
    expect(labelTargetLines("Bahiagrass")).toEqual(["lawn"]);
    expect(labelTargetLines("Lawn burweed")).toEqual(["lawn"]);
    // Hyphenated and spaced spellings both read as WDO work.
    expect(labelTargetLines("Wood-decay fungi")).toEqual(["termite"]);
    expect(labelTargetLines("Wood decay fungi")).toEqual(["termite"]);
  });

  it("reads moles as a pest target without stealing mole crickets", () => {
    // Talpirid's only target is "Moles"; failing closed would have left a mole
    // treatment with nothing prefilled at all (codex P2 r3).
    expect(labelTargetLines("Moles")).toEqual(["pest"]);
    expect(filterLabelTargetsForLine(["Moles"], lines("Quarterly Pest Control"))).toEqual([
      "Moles",
    ]);
    // The turf pattern still claims mole crickets first.
    expect(labelTargetLines("Tawny mole crickets")).toEqual(["lawn"]);
    expect(labelTargetLines("Mole crickets")).toEqual(["lawn"]);
  });
});

const lines = (serviceType) => allowedTargetLinesForServiceType(serviceType);

describe("filterLabelTargetsForLine", () => {
  // Real catalog rows (products_catalog.target_pests, prod 2026-08-01).
  // TALSTAR is the pre-20260830000020 list, kept as a mixed-line
  // classification fixture; the row's live targets are now the spider list
  // covered below.
  const TALSTAR = [
    "Ghost ants",
    "Big-headed ants",
    "Fire ants",
    "Smokybrown cockroaches",
    "Southern chinch bugs",
  ];
  const BIFEN_IT = [
    "Ghost ants",
    "Big-headed ants",
    "Fire ants",
    "American cockroaches",
    "Wolf spiders",
    "Mosquitoes",
  ];

  it("drops turf targets on a pest visit and caps at the prefill max", () => {
    expect(filterLabelTargetsForLine(TALSTAR, lines("Quarterly Pest Control"))).toEqual([
      "Ghost ants",
      "Big-headed ants",
      "Fire ants",
    ]);
  });

  it("splits Talstar P's 20260830000020 list: spiders on pest, chinch/fire ants on lawn", () => {
    // Owner 2026-08-29 + codex P1 on #3611: the spiders lead the list so a
    // pest visit's 3-target cap keeps exactly them, while the preserved
    // lawn targets keep the chinch-curative prefill alive on lawn visits.
    const talstarNext = [
      "Widow spiders",
      "Orb-weaver spiders",
      "Jumping spiders",
      "Southern chinch bugs",
      "Fire ants",
    ];
    const spiders = talstarNext.slice(0, 3);
    expect(filterLabelTargetsForLine(talstarNext, lines("Quarterly Pest Control"))).toEqual(spiders);
    expect(filterLabelTargetsForLine(talstarNext, lines("Pest Re-Service"))).toEqual(spiders);
    expect(filterLabelTargetsForLine(talstarNext, lines("Lawn Care Program"))).toEqual([
      "Southern chinch bugs",
      "Fire ants",
    ]);
    expect(filterLabelTargetsForLine(talstarNext, lines("Tree & Shrub Care"))).toEqual([]);
  });

  it("keeps only lawn-relevant targets on a lawn visit (fire ants are both)", () => {
    expect(filterLabelTargetsForLine(TALSTAR, lines("Lawn Care Program"))).toEqual([
      "Fire ants",
      "Southern chinch bugs",
    ]);
  });

  it("keeps fleas and ticks on a lawn visit — the turf insecticides carry them", () => {
    // Topchoice Granular is turf insect control; its label targets are all
    // yard work, so a lawn visit gets the full cap, not two (codex P2 r2).
    const TOPCHOICE = ["Fire ants", "Tawny mole crickets", "Fleas", "Ticks"];
    expect(filterLabelTargetsForLine(TOPCHOICE, lines("Lawn Care Program"))).toEqual([
      "Fire ants",
      "Tawny mole crickets",
      "Fleas",
    ]);
    // They still read on the pest line — mole crickets are the turf-only one.
    expect(
      filterLabelTargetsForLine(TOPCHOICE, lines("Quarterly Pest Control")),
    ).toEqual(["Fire ants", "Fleas", "Ticks"]);
  });

  it("prefills nothing ornamental-appropriate from a structural label on tree & shrub", () => {
    expect(filterLabelTargetsForLine(TALSTAR, lines("Tree & Shrub Care"))).toEqual([]);
  });

  it("keeps a combined visit's targets from BOTH lines", () => {
    const combined = lines("Lawn + Tree & Shrub");
    expect(filterLabelTargetsForLine(TALSTAR, combined)).toEqual([
      "Fire ants",
      "Southern chinch bugs",
    ]);
    expect(
      filterLabelTargetsForLine(["Spider mites", "Leafminers"], combined),
    ).toEqual(["Spider mites", "Leafminers"]);
  });

  it("keeps ornamental targets on tree & shrub and drops them elsewhere", () => {
    const avid = ["Spider mites", "Leafminers"];
    expect(filterLabelTargetsForLine(avid, lines("Tree & Shrub Care"))).toEqual(avid);
    // "Spider mites" must classify as ornamental, not as a spider.
    expect(filterLabelTargetsForLine(avid, lines("Quarterly Pest Control"))).toEqual([]);
  });

  it("keeps caterpillars on lawn AND tree & shrub — Conserve SC treats both", () => {
    const conserve = ["Caterpillars", "Chilli thrips", "Tropical sod webworms"];
    expect(filterLabelTargetsForLine(conserve, lines("Lawn Care Program"))).toEqual([
      "Caterpillars",
      "Tropical sod webworms",
    ]);
    expect(filterLabelTargetsForLine(conserve, lines("Tree & Shrub Care"))).toEqual([
      "Caterpillars",
      "Chilli thrips",
    ]);
  });

  it("keeps only mosquito targets on a mosquito visit", () => {
    expect(filterLabelTargetsForLine(BIFEN_IT, lines("WaveGuard Mosquito"))).toEqual([
      "Mosquitoes",
    ]);
  });

  it("keeps WDO targets on a termite visit, including carpenter ants", () => {
    const termidor = [
      "Subterranean termites",
      "Formosan termites",
      "Carpenter ants",
    ];
    expect(
      filterLabelTargetsForLine(termidor, lines("Termite Treatment")),
    ).toEqual(termidor);
    // A pest-primary combined visit keeps its termite targets too.
    expect(
      filterLabelTargetsForLine(
        termidor,
        lines("Quarterly Pest + Termite Bait Station"),
      ),
    ).toEqual(termidor);
  });

  it("keeps turf insects on lawn — mole crickets are not household crickets", () => {
    expect(
      filterLabelTargetsForLine(
        ["White grubs", "Tawny mole crickets", "Tropical sod webworms"],
        lines("Lawn Care Program"),
      ),
    ).toEqual(["White grubs", "Tawny mole crickets", "Tropical sod webworms"]);
  });

  it("passes unclassified targets (nutrition goals) on any line, still capped", () => {
    const lesco = [
      "Nitrogen green-up",
      "Color & density",
      "Potassium root support",
      "Iron chlorosis (yellowing turf)",
    ];
    const kept = filterLabelTargetsForLine(lesco, lines("Lawn Care Program"));
    expect(kept).toHaveLength(MAX_LABEL_TARGET_PREFILL);
    expect(kept).toEqual(lesco.slice(0, MAX_LABEL_TARGET_PREFILL));
  });

  it("defaults a missing/empty line set to the pest line", () => {
    expect(filterLabelTargetsForLine(TALSTAR, undefined)).toEqual([
      "Ghost ants",
      "Big-headed ants",
      "Fire ants",
    ]);
    expect(filterLabelTargetsForLine(TALSTAR, new Set())).toEqual([
      "Ghost ants",
      "Big-headed ants",
      "Fire ants",
    ]);
  });
});

describe("productTargetsNutrition", () => {
  it("flags fertilizer-family products for the nutrition suggestion list", () => {
    expect(productTargetsNutrition({ category: "fertilizer" })).toBe(true);
    expect(productTargetsNutrition({ category: "Micronutrient Fertilizer" })).toBe(true);
    expect(productTargetsNutrition({ product_category: "Biostimulant" })).toBe(true);
  });

  it("stays false for control products and unknown rows", () => {
    expect(productTargetsNutrition({ category: "insecticide" })).toBe(false);
    expect(productTargetsNutrition({ category: "herbicide" })).toBe(false);
    expect(productTargetsNutrition({ category: "" })).toBe(false);
    expect(productTargetsNutrition(undefined)).toBe(false);
  });
});

describe("isPerBasisUnit", () => {
  it("recognizes label-native per-basis units", () => {
    for (const unit of [
      "fl_oz/gal", "g/gal", "ml/gal", "fl_oz/100gal", "oz/100gal", "g/spot",
      "ml/inch dbh", "g/inch dbh", "ml/palm", "oz/acre", "fl_oz/acre",
      "lb/acre", "gal/acre", "lb/100sf", "each/100sf", "each/acre",
      "fl_oz/50ft", "each/15ft", "each/20ft", "each/station", "each/placement",
      "lb/gal", "gal/gal",
    ]) {
      expect(isPerBasisUnit(unit)).toBe(true);
    }
  });

  it("keeps plain and per-1,000 area units on the derived-total path", () => {
    for (const unit of ["oz", "fl_oz", "ml", "g", "lb", "gal", "each", "", null, undefined]) {
      expect(isPerBasisUnit(unit)).toBe(false);
    }
    // Per-1,000 rates live in default_rate_per_1000 and keep the
    // rate × sqft / 1,000 derived Total — never the per-basis path.
    expect(isPerBasisUnit("oz/1000sf")).toBe(false);
    expect(isPerBasisUnit("lb/1000sf")).toBe(false);
    expect(isPerBasisUnit("g/1000sf")).toBe(false);
  });
});

describe("catalogUnitOption", () => {
  it("renders an extra option for a catalog unit outside the standard list", () => {
    const option = catalogUnitOption("g/spot", ["oz", "fl_oz"]);
    expect(option.props.value).toBe("g/spot");
    expect(option.props.children).toBe("g/spot");
  });

  it("humanizes underscores in the label but keeps the raw value", () => {
    const option = catalogUnitOption("fl_oz/100gal", ["oz", "fl_oz"]);
    expect(option.props.value).toBe("fl_oz/100gal");
    expect(option.props.children).toBe("fl oz/100gal");
  });

  it("returns null for a standard or missing unit", () => {
    expect(catalogUnitOption("oz", ["oz", "fl_oz"])).toBeNull();
    expect(catalogUnitOption("", ["oz", "fl_oz"])).toBeNull();
    expect(catalogUnitOption(null, ["oz", "fl_oz"])).toBeNull();
  });
});

describe("default pest tank mix (owner ruling 2026-09-26, supersedes 2026-08-29)", () => {
  const CATALOG = [
    { id: 1, name: "Advion Ant Bait Gel" },
    { id: 2, name: "LESCO 90/10 Nonionic Surfactant" },
    { id: 3, name: "Taurus SC" },
    { id: 4, name: "LESCO Crosscheck Plus" },
    // The house bifenthrin until 2026-11-18: still in the catalog, never seeded.
    { id: 7, name: "Atticus Talak 7.9 F" },
    // The old bare surfactant identity — must never be substituted in.
    { id: 5, name: "Non-ionic Surfactant", category: "adjuvant" },
    // The retired Talstar P row (inactive in prod) — must never resolve.
    { id: 6, name: "Talstar P" },
  ];

  it("seeds every canonical recurring general-pest alias, one-time pest, and pest re-services", () => {
    // The recurring vocabulary mirrors the 20260514000009 alias set —
    // all three naming generations plus the legacy forms (codex P1 on
    // #3611: Semiannual and "Recurring Pest Control" were missed).
    [
      "General Pest Control",
      "General Pest Control (Monthly)",
      "General Pest Control (Bi-Monthly)",
      "General Pest Control (Quarterly)",
      "General Pest Control (Semiannual)",
      "General Pest Control Service (Bi-Monthly)",
      "General Pest Control Service (Semiannual)",
      "Monthly Pest Control Service",
      "Bi-Monthly Pest Control Service",
      "Quarterly Pest Control Service",
      "Semiannual Pest Control Service",
      "Monthly Pest Control",
      "Bi-Monthly Pest Control",
      "Quarterly Pest Control",
      "Recurring Pest Control",
      "Pest Re-Service",
      "Pest Control Re-Service",
      // Owner 2026-09-26: the one-time visit joins the mix too — the
      // 2026-08-29 list deliberately left it off.
      "One-Time Pest Control Service",
      "One Time Pest Control",
    ].forEach((serviceType) =>
      expect(isPestDefaultMixVisit({ serviceType }), serviceType).toBe(true),
    );
    // The callback FLAG counts even when the cloned visit keeps its
    // recurring display name.
    expect(isPestDefaultMixVisit({ serviceType: "Pest Control Service", isCallback: true })).toBe(true);
  });

  it("stays off the bare one-time job and specialty pest lanes, and off other lines", () => {
    [
      "Pest Control Service", // bare = a different, unnamed job (alias-list exclusion — unaffected by the one-time addition, which names "…pest control…" explicitly)
      "General Pest Control (Initial)", // initial scope differs (alias-list exclusion)
      "General Pest Control + Lawn Care", // combo (alias-list exclusion)
      "Initial Pest Cleanout",
      "Rodent Monitoring (Monthly)",
      "Bed Bug Treatment",
      "Flea & Tick Yard Treatment",
      "German Roach Cleanout",
      "Mosquito Control (Monthly)",
      "Lawn Care Re-Service",
      "Quarterly Termite Active Bait Station Service",
      "WDO Inspection (Termite Letter)",
    ].forEach((serviceType) =>
      expect(isPestDefaultMixVisit({ serviceType }), serviceType).toBe(false),
    );
  });

  it("recognizes the bare one-time label by its stable catalog key (Codex r3 P2, PR #5049)", () => {
    // Admin-created one-time jobs are often scheduled under the bare
    // "Pest Control Service" label (admin-schedule.js's
    // EDIT_FALLBACK_SERVICES scheduler fallback + legacy rows) — the
    // label test alone (above) deliberately keeps excluding that bare
    // name, so the key is what must carry it, checked across every field
    // a caller's dispatch-shaped service object might carry it under.
    expect(isPestDefaultMixVisit({
      serviceType: "Pest Control Service",
      completionProfile: { serviceKey: "one_time_pest_control" },
    })).toBe(true);
    expect(isPestDefaultMixVisit({
      serviceType: "Pest Control Service",
      serviceKey: "one_time_pest_control",
    })).toBe(true);
    expect(isPestDefaultMixVisit({
      serviceType: "Pest Control Service",
      service_key_snapshot: "one_time_pest_control",
    })).toBe(true);
    // A specialty visit stays off even with a bare-ish label AND a
    // non-matching key — the mix only ever fires for THIS one key.
    expect(isPestDefaultMixVisit({
      serviceType: "Pest Control Service",
      completionProfile: { serviceKey: "tick_control" },
    })).toBe(false);
    // Specialty label exclusions (checked first, against the label) still
    // win even over a stray/incorrect one_time_pest_control key.
    expect(isPestDefaultMixVisit({
      serviceType: "Mosquito Control (Monthly)",
      completionProfile: { serviceKey: "one_time_pest_control" },
    })).toBe(false);
  });

  it("resolves Taurus SC, LESCO Crosscheck Plus, and the LESCO 90/10 surfactant with the house totals", () => {
    const selections = pestDefaultMixSelections(CATALOG);
    expect(selections.map((s) => [s.product.name, s.totalAmount])).toEqual([
      ["Taurus SC", 0.3],
      ["LESCO Crosscheck Plus", 1.25],
      // Exact identity only — the bare "Non-ionic Surfactant", the
      // retired "Talstar P" and the old "Atticus Talak 7.9 F" rows are never eligible.
      ["LESCO 90/10 Nonionic Surfactant", 0.125],
    ]);
  });

  it("takes the amounts of the home the Job tab showed, with the starting rate on the same number", () => {
    const selections = pestDefaultMixSelections(CATALOG, pestTanks(400));
    expect(selections.map((s) => [s.product.name, s.totalAmount])).toEqual([
      ["Taurus SC", 0.5],
      ["LESCO Crosscheck Plus", 2.187],
      ["LESCO 90/10 Nonionic Surfactant", 0.218],
    ]);
    expect(resolveRatePrefill(selections[1].product, { applicationMethod: "perimeter_spray", serviceLine: "pest" }).rate).toBe(2.187);
  });

  it("skips a missing entry instead of substituting another product", () => {
    expect(
      pestDefaultMixSelections(CATALOG.filter((p) => p.name !== "Taurus SC"))
        .map((s) => s.product.name),
    ).toEqual(["LESCO Crosscheck Plus", "LESCO 90/10 Nonionic Surfactant"]);
    // With the intended surfactant retired, the bare lawn/legacy surfactant
    // must NOT be auto-recorded in its place (codex P1 on #3611) — the
    // entry is skipped.
    expect(
      pestDefaultMixSelections(CATALOG.filter((p) => p.name !== "LESCO 90/10 Nonionic Surfactant"))
        .map((s) => s.product.name),
    ).toEqual(["Taurus SC", "LESCO Crosscheck Plus"]);
    // Talstar P being in the catalog (inactive rows can still be loaded)
    // never substitutes for Crosscheck, and neither does Talak (owner 2026-11-18).
    expect(
      pestDefaultMixSelections(CATALOG.filter((p) => p.name !== "LESCO Crosscheck Plus"))
        .map((s) => s.product.name),
    ).toEqual(["Taurus SC", "LESCO 90/10 Nonionic Surfactant"]);
  });
});

describe("isAdjuvantProduct — no pest default for surfactants", () => {
  it("screens adjuvants by category and by name", () => {
    expect(isAdjuvantProduct({ name: "Non-ionic Surfactant", category: "adjuvant" })).toBe(true);
    expect(isAdjuvantProduct({ name: "LESCO 90/10 Nonionic Surfactant" })).toBe(true);
    expect(isAdjuvantProduct({ name: "Talstar P", category: "insecticide" })).toBe(false);
  });

  it("keeps the surfactant's rate blank, with no label note, where an insecticide opens at its rule", () => {
    const resolved = resolveRatePrefill(
      { name: "Non-ionic Surfactant", category: "adjuvant" },
      { applicationMethod: "perimeter_spray", serviceLine: "pest" },
    );
    expect(resolved.usePestSprayDefault).toBe(false);
    expect(resolved.rate).toBe("");
    expect(resolved.checkLabel).toBeUndefined();
    // A liquid insecticide opens at its label's rule for the band, not at 4.
    const insecticide = resolveRatePrefill(
      { name: "Adjourn SC", category: "insecticide", epa_reg_number: "91234-243" },
      { applicationMethod: "perimeter_spray", serviceLine: "pest" },
    );
    expect(insecticide.usePestSprayDefault).toBe(false);
    expect(insecticide).toMatchObject({ rate: 0.5, rateUnit: "fl_oz/gal" });
  });
});

describe("resolveRatePrefill labelMaxRate (codex P1 r18)", () => {
  it("carries a per-basis band's upper bound as the review ceiling", () => {
    const resolved = resolveRatePrefill(
      { name: "Adjourn SC", default_rate: "0.25-1.5", default_unit: "fl_oz/gal" },
      { applicationMethod: "perimeter_spray", serviceLine: "pest" },
    );
    expect(resolved.labelMaxRate).toBe(1.5);
  });

  it("a single-value per-basis rate is its own ceiling", () => {
    const resolved = resolveRatePrefill(
      { name: "Gravex", default_rate: "1.2", default_unit: "fl_oz/100gal" },
      { applicationMethod: "broadcast_spray", serviceLine: "lawn" },
    );
    expect(resolved.labelMaxRate).toBe(1.2);
  });

  it("per-1,000 products keep their ceiling in max_label_rate_per_1000 (no per-basis max)", () => {
    const resolved = resolveRatePrefill(
      { name: "T-Storm", default_rate_per_1000: 1.5, default_unit: "lb" },
      { applicationMethod: "granular_broadcast", serviceLine: "lawn" },
    );
    expect(resolved.labelMaxRate).toBeNull();
  });
});
