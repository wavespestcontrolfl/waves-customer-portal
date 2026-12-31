import { describe, expect, it } from "vitest";
import { folded, groupSops, lineIn, says, searchSheets, searchSops, searchWords } from "./sopGroups";

const service = (name, category, programKey, serviceKey = name) => ({ name, category, programKey, serviceKey, isLawn: programKey === "st_augustine" });
const SERVICES = [
  service("Rodent Inspection Service", "inspection", "rodent"),
  service("Waves Assessment", "inspection", "assessment"),
  service("Pest Inspection Service", "inspection", "field_checklist", "pest_inspection"),
  service("Monthly Lawn Care Service", "lawn_care", "st_augustine"),
  service("Lawn Plugging Service", "lawn_care", "field_checklist"),
  service("Bi-Monthly Pest Control Service", "pest_control", "pest"),
  service("German Roach Initial Service (3-Visit)", "pest_control", "cockroach"),
  service("Flea Control Service", "specialty", "flea"),
  service("Bee / Wasp Nest Removal Service", "specialty", "bee_wasp"),
  service("Rodent Trapping, Exclusion & Sanitation Service", "rodent", "rodent"),
  service("Bora-Care Wood Treatment Service", "termite", "termite"),
  service("Mosquito Misting System Service", "mosquito", "field_checklist"),
  service("Bi-Monthly Tree & Shrub Care Service", "tree_shrub", "tree_shrub"),
  service("Palm Injection Service", "tree_shrub", "palm_injection"),
  service("Bird and rodent mites", "pest_control", "specialty_pest"),
];
const titles = (view) => groupSops(SERVICES, view).map((group) => group.title);
const found = (query) => searchSops(SERVICES, searchWords(query)).map(({ name }) => name);

describe("groupSops", () => {
  it("puts every service under one heading, and carries cockroach, termite and the rest in Pest", () => {
    expect(groupSops(SERVICES).flatMap((group) => group.services)).toHaveLength(SERVICES.length);
    expect(titles("lawn")).toEqual(["Lawn care", "Lawn projects"]);
    expect(titles("tree-shrub")).toEqual(["Tree & shrub", "Palm"]);
    expect(titles("pest")).toEqual(["General pest", "Cockroach", "Termite", "Rodent", "Mosquito", "Flea, bed bug, bee and wasp", "Specialty pests"]);
    expect(titles("all")).toEqual([...titles("lawn"), ...titles("tree-shrub"), ...titles("pest"), "General"]);
    expect(groupSops(SERVICES).at(-1).services.map(({ name }) => name)).toEqual(["Waves Assessment"]);
  });

  it("lists the services under a heading A to Z", () => {
    const pest = ["Quarterly Pest Control Service", "Bi-Monthly Pest Control Service"].map((name) => service(name, "pest_control", "pest"));
    expect(groupSops(pest)[0].services.map(({ name }) => name)).toEqual(["Bi-Monthly Pest Control Service", "Quarterly Pest Control Service"]);
  });

  it("never drops a service it has no heading for", () => {
    expect(groupSops([service("New thing", "something_new", null)])).toEqual([{ title: "General", services: [expect.objectContaining({ name: "New thing" })] }]);
  });
});

describe("lineIn", () => {
  it("shows a pest with no line of its own, like a centipede, in Pest, and what every customer hears in no one line", () => {
    const cards = [{ line: "lawn" }, { line: "tree_shrub" }, { line: "termite" }, { line: null }, { line: "general" }];
    expect(cards.filter(lineIn("lawn"))).toEqual([{ line: "lawn" }]);
    expect(cards.filter(lineIn("tree-shrub"))).toEqual([{ line: "tree_shrub" }]);
    expect(cards.filter(lineIn("pest"))).toEqual([{ line: "termite" }, { line: null }]);
  });
});

describe("the search", () => {
  it.each([
    ["roaches", ["German Roach Initial Service (3-Visit)"]],
    ["the SOP for german roach initial", ["German Roach Initial Service (3-Visit)"]],
    ["bimonthly pest", ["Bi-Monthly Pest Control Service"]],
    ["bi monthly pest", ["Bi-Monthly Pest Control Service"]],
    ["lawn care this month", ["Monthly Lawn Care Service", "Lawn Plugging Service"]],
    ["rodent trapping exclusion", ["Rodent Trapping, Exclusion & Sanitation Service"]],
    ["fleas", ["Flea Control Service"]], // not every service under the heading that lists fleas
    ["bee", ["Bee / Wasp Nest Removal Service"]],
    ["cockroach", ["German Roach Initial Service (3-Visit)"]], // by its heading
    ["tree and shrub", ["Bi-Monthly Tree & Shrub Care Service", "Palm Injection Service"]],
    ["zebra", []],
    ["for", []], // on the way to "formosan"
  ])("finds by %s", (query, names) => expect(found(query)).toEqual(names));

  it("finds a script or a checklist by its name or its heading", () => {
    const sheets = [{ name: "Too Expensive", group: "Scripts" }, { name: "Tree & Shrub — Standard Visit", group: "Checklists" }];
    const names = (query) => searchSheets(sheets, searchWords(query)).map(({ name }) => name);
    expect(names("expensive")).toEqual(["Too Expensive"]);
    expect(names("scripts")).toEqual(["Too Expensive"]);
    expect(names("standard visit")).toEqual(["Tree & Shrub — Standard Visit"]);
    expect(names("zebra")).toEqual([]);
  });

  it("finds a guide by a word it says, and not by a part of one", () => {
    const guides = [{ name: "General Pest", group: "Guides", text: folded(["Keep bait off treated baseboards.", null]) }];
    const names = (query) => searchSheets(guides, searchWords(query)).map(({ name }) => name);
    expect(names("baits")).toEqual(["General Pest"]);
    expect(names("board")).toEqual([]);
  });

  it.each([
    ["whiteflies", "Ficus Whitefly", "whole"],
    ["bushes", "Bush", "whole"],
    ["mealy bug", "Longtailed Mealybug", "whole"], // two words for one
    ["bee", "June Beetle", "start"],
    ["worm", "Fall Armyworm", "inside"],
    ["s", "Spider", "start"], // on the way to a name: not every entry
  ])("fits %s to %s", (query, name, best) => {
    const fits = (how) => says(folded([name]), searchWords(query), how);
    expect([fits("whole"), fits("start"), fits()]).toEqual([best === "whole", best !== "inside", true]);
  });

  it("does not fit one letter to a name without it", () => expect(says(folded(["Cat Flea"]), searchWords("s"))).toBe(false));

  it("asks for nothing when only the asking words are there", () => {
    for (const query of ["", "open", "SOPs", "protocol steps"]) expect(searchWords(query)).toEqual([]);
  });
});
