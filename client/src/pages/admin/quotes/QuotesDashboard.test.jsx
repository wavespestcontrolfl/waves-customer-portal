// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { duration, quoteSlides, slideMatches } from "./quote-slides";

vi.mock("../../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
import { adminFetch } from "../../../utils/admin-fetch";
const seen = vi.hoisted(() => ({}));
vi.mock("../../../lib/portalVersion", () => ({ subscribeApiWrites: (listen) => { seen.saved = listen; return () => {}; }, writesInFlight: () => 0 }));
import { clearAdminReadCache } from "../../../lib/adminReadCache";
import QuotesDashboard from "./QuotesDashboard";

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const bucket = (start, end, won, lost, minutes) => ({ start, end, won: { count: won, value: won * 640 }, lost: { count: lost, value: lost * 500 }, speed: { minutes, people: 9 } });
const counts = (fields) => ({ live: 0, five: 0, hour: 0, day: 0, later: 0, booked: 0, none: 0, unclear: 0, ...fields });
const FEED = {
  period: "6m", unit: "month", unfinished: true, buckets: [bucket("2026-11-01", "2026-11-30", 24, 10, 48), bucket("2026-12-01", "2026-12-25", 16, 8, 22)],
  speed: { since: "2026-12-27", people: 50, real: counts({ live: 20, five: 5, hour: 5, day: 5, later: 5, none: 10 }), office: counts({ live: 20, five: 10, hour: 5, later: 5, none: 10 }) },
  waiting: [{ leadId: "l1", name: "Pat Fixture", askedAt: "2026-12-26T12:00:00Z" }, { leadId: "l2", name: "Sam Fixture", askedAt: "2026-12-26T15:00:00Z" }],
  steps: { asked: 80, contacted: 75, sent: 70, opened: 60, won: 40 },
  lostReasons: [{ reason: "price", count: 9 }, { reason: "no_response", count: 6 }, { reason: "none", count: 3 }],
  services: [{ key: "pest", label: "Pest Control", won: 34, total: 50, winRatePct: 68 }, { key: "wdo", label: "WDO", won: 3, total: 3, winRatePct: 100 }],
};
const sent = (fields) => ({ id: fields.id, status: "sent", sentAt: "2026-12-20T15:00:00Z", monthlyTotal: 60, ...fields });
const OPEN = { estimates: [sent({ id: "a" }), sent({ id: "b", monthlyTotal: 40 }), sent({ id: "c", archivedAt: "2026-12-21T15:00:00Z" })], truncated: false, newLeads: 3 };
const slidesOf = (feed = {}, open = OPEN) => Object.fromEntries(quoteSlides({ value: { ...FEED, ...feed } }, { value: open }, { onList() {}, onLead() {} }).map((slide) => [slide.name, slide]));

describe("quoteSlides", () => {
  it("opens each card with what it shows, with no gray line, and a note only where the count needs one", () => {
    const slides = slidesOf();
    expect(Object.values(slides).map((s) => s.say)).toEqual([
      "You won more quotes than you lost, 40 to 18", "You won more dollars than you lost, $25,600 to $9,000", "Half the people who ask say yes", "2 people are waiting now", "10 of 50 people got no answer", "70% answered within 1 hour, counting open hours only", "Missed calls and messages wait 22 min for a first answer", "2 open quotes are worth $100 a month", "Price loses the most, 50% of losses", "Pest Control wins the most often, 68% of the time",
    ]);
    for (const slide of Object.values(slides)) expect(slide.sub).toBeUndefined();
    expect(Object.values(slides).filter((s) => s.note).map((s) => [s.name, s.note])).toEqual([
      ["Speed", "Counting from Dec 27, 2026. Personal phone calls are not counted"],
    ]);
  });

  it("says which side is ahead, and that they are level when they are", () => {
    const say = (won, lost) => slidesOf({ buckets: [bucket("2026-12-01", "2026-12-25", won, lost, 22)] })["Won and lost"].say;
    expect(say(147, 202)).toBe("You lost more quotes than you won, 202 to 147");
    expect(say(5, 5)).toBe("You won as many quotes as you lost, 5 each");
  });

  it("says a wait went down only when enough people waited at both ends", () => {
    const people = (n) => slidesOf({ buckets: FEED.buckets.map((b) => ({ ...b, speed: { ...b.speed, people: n } })) })["Usual wait"].say;
    expect(people(10)).toBe("Missed calls and messages wait 22 min for a first answer, down from 48 min");
    expect(people(9)).toBe("Missed calls and messages wait 22 min for a first answer");
  });

  it("names the top reason with its share, never one of two that tie", () => {
    const say = (...reasons) => slidesOf({ lostReasons: reasons.map(([reason, count]) => ({ reason, count })) })["Lost reasons"].say;
    expect(say(["none", 6], ["price", 4])).toBe("60% of losses have no reason given");
    expect(say(["diy", 3], ["price", 1])).toBe("Doing it themselves is the top reason you lose, 75% of losses");
    expect(say(["price", 4], ["diy", 4])).toBe("No one reason loses the most");
  });

  it("says what is open now in words that fit one, none and no monthly price", () => {
    const say = (...estimates) => slidesOf({}, { ...OPEN, estimates }).Open.say;
    expect(say(sent({ id: "a" }))).toBe("1 open quote is worth $60 a month");
    expect(say(sent({ id: "a", monthlyTotal: 0 }))).toBe("1 quote is open");
    expect(say()).toBe("No quotes are open");
  });

  it("says won and lost for a tapped month, never accepted", () => {
    const { "Won and lost": counts, Value } = slidesOf();
    expect(counts.line.map((p) => [p.name, p.value])).toEqual([["Nov", "24 won, 10 lost"], ["Dec so far", "16 won, 8 lost"]]);
    expect(Value.line[1].value).toBe("$10,240 won, $4,000 lost");
  });

  it("names a week by its days", () => {
    const buckets = [bucket("2026-11-26", "2026-12-04", 2, 1, 30), bucket("2026-12-05", "2026-12-11", 2, 1, 30), bucket("2026-12-12", "2026-12-12", 1, 0, null)];
    const { "Won and lost": counts, "Usual wait": wait } = slidesOf({ unit: "week", unfinished: false, buckets });
    expect(counts.line.map((p) => p.name)).toEqual(["Nov 26 to Dec 4", "Dec 5 to 11", "Dec 12"]);
    expect(wait.say).toBe("Missed calls and messages wait 30 min for a first answer");
    expect(wait.line).toHaveLength(2); // no first contact is no point, not an instant answer
  });

  it("counts steps and reasons with their share, and names no winner from a few estimates", () => {
    const slides = slidesOf();
    expect(slides.Steps.rows.map((r) => r.value)).toEqual(["80", "75 (94%)", "70 (88%)", "60 (75%)", "40 (50%)"]);
    expect(slides["Lost reasons"].rows.map((r) => [r.label, r.value])).toEqual([["Price", "9 (50%)"], ["No response", "6 (33%)"], ["No reason given", "3 (17%)"]]);
    expect(slides.Services.rows.map((r) => r.value)).toEqual(["68% of 50", "100% of 3"]);
    expect(slidesOf({ services: FEED.services.slice(1) }).Services.say).toBe("Too few to name a winner");
    expect(slidesOf({ steps: { ...FEED.steps, won: 20 } }).Steps.say).toBe("25% of people who ask say yes");
  });

  it("shows how soon everyone who asked was answered, each person in one row, with a rare row only when it is used", () => {
    const { Speed } = slidesOf();
    expect(Speed.rows.map((r) => [r.label, r.value])).toEqual([
      ["Picked up live", "20 (40%)"], ["Within 5 min", "5 (10%)"], ["Within 1 hour", "5 (10%)"], ["Same day", "5 (10%)"], ["Next day or later", "5 (10%)"], ["Not answered", "10 (20%)"],
    ]);
    const one = { since: null, people: 1, real: counts({ booked: 1 }), office: counts({ booked: 1 }) };
    expect(slidesOf({ speed: one }).Speed).toMatchObject({ say: "Everyone got an answer or booked", note: "Personal phone calls are not counted" });
    expect(slidesOf({ speed: one }).Speed.rows.map((r) => r.label)).toContain("Booked, no reply on record");
    expect(slidesOf({ speed: { ...one, real: counts({ live: 1 }) } }).Speed.say).toBe("Everyone got an answer");
    const unsure = { since: null, people: 1, real: counts({ unclear: 1 }), office: counts({ unclear: 1 }) };
    expect(slidesOf({ speed: unsure }).Speed.say).toBe("1 of 1 person may have no answer");
  });

  it("names who still waits and for how long", () => {
    vi.useFakeTimers({ now: new Date("2026-12-26T18:00:00Z") });
    expect(slidesOf()["Still waiting"].rows.map((r) => [r.label, r.value])).toEqual([["Pat Fixture", "6 hours"], ["Sam Fixture", "3 hours"]]);
    vi.useRealTimers();
    const many = Array.from({ length: 14 }, (_, i) => ({ leadId: `l${i}`, name: "Pat Fixture", askedAt: "2026-12-26T12:00:00Z" }));
    expect(slidesOf({ waiting: many })["Still waiting"]).toMatchObject({ say: "14 people are waiting now", note: "And 2 more" });
    expect(slidesOf({ waiting: [] })["Still waiting"]).toEqual(expect.objectContaining({ say: "Nobody is waiting" }));
  });

  it("says when a period has nothing, never a zero chart", () => {
    const slides = slidesOf({ buckets: [bucket("2026-12-01", "2026-12-01", 0, 0, null)], steps: { asked: 0 }, lostReasons: [], services: [], speed: { ...FEED.speed, people: 0 } });
    expect(["Won and lost", "Value", "Steps", "Speed", "Office hours", "Usual wait", "Lost reasons", "Services"].map((name) => slides[name].say)).toEqual([
      "None won or lost yet", "No dollars won yet", "Nobody asked yet", "Nobody asked since Dec 27, 2026", "Nobody asked since Dec 27, 2026", "No first answer yet", "Nobody lost", "None won or lost yet",
    ]);
    expect(slides["Won and lost"].line).toBeUndefined();
  });

  it("words a length of time at each size", () => {
    expect([0, 59, 60, 90, 1440, 4000].map(duration)).toEqual(["0 min", "59 min", "1 hour", "1.5 hours", "1 day", "2.8 days"]);
  });

  it("finds a card by its name, what it says and its rows", () => {
    const find = (typed) => Object.values(slidesOf()).filter((s) => slideMatches(s, typed)).map((s) => s.name);
    expect(find("speed")).toEqual(["Still waiting", "Speed", "Office hours", "Usual wait"]);
    expect(find("  First CONTACT ")).toEqual(["Speed", "Office hours", "Usual wait"]);
    expect(find("pat fixture")).toEqual(["Still waiting"]);
    expect(find("price")).toEqual(["Lost reasons"]);
    expect(find("going cold")).toEqual(["Open"]);
    expect(find("")).toHaveLength(10);
    expect(find("xyz")).toEqual([]);
  });
});

const Address = () => <output>{useLocation().search}</output>;
const show = (props = {}, at = "/admin/pipeline?tab=dashboard") => render(
  <MemoryRouter initialEntries={[at]}><QuotesDashboard readEstimates={async () => ({ rows: OPEN.estimates, truncated: false })} onList={() => {}} {...props} /><Address /></MemoryRouter>,
);
const answer = (charts = FEED) => adminFetch.mockImplementation(async (path) => {
  if (path.startsWith("/admin/leads?")) return { leads: [], total: 3 };
  if (charts instanceof Error) throw charts;
  return charts;
});

describe("QuotesDashboard", () => {
  it("shows ten cards for six months, and reads and keeps another time", async () => {
    answer();
    const { container } = show();
    expect(await screen.findByText("You won more quotes than you lost, 40 to 18")).toBeInTheDocument();
    expect(await screen.findByText("2 open quotes are worth $100 a month")).toBeInTheDocument();
    expect(container.querySelectorAll(".waves-slides > [role=group]")).toHaveLength(10);
    expect(screen.queryByText(/Dots:/)).toBeNull();
    const time = screen.getByRole("combobox", { name: "Time" });
    expect(time).toHaveValue("6m");
    fireEvent.change(time, { target: { value: "30d" } });
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith("/admin/leads/analytics/quotes?period=30d"));
    expect(container.querySelector("output").textContent).toBe("?tab=dashboard&period=30d");
    expect(adminFetch.mock.calls.filter(([path]) => path.startsWith("/admin/leads?"))).toHaveLength(1); // Open is now, whatever the time
  });

  it("opens on the time in the address, and on six months when it is not one", async () => {
    answer();
    show({}, "/admin/pipeline?tab=dashboard&period=last_year");
    expect(screen.getByRole("combobox", { name: "Time" })).toHaveValue("last_year");
    cleanup();
    show({}, "/admin/pipeline?tab=dashboard&period=never");
    expect(screen.getByRole("combobox", { name: "Time" })).toHaveValue("6m");
    await screen.findByText("You won more quotes than you lost, 40 to 18");
  });

  it("narrows to what is typed, and says when nothing matches", async () => {
    answer();
    show();
    await screen.findByText("You won more quotes than you lost, 40 to 18");
    const box = screen.getByRole("searchbox", { name: "Search charts" });
    fireEvent.change(box, { target: { value: "speed" } });
    expect(screen.getByText("Missed calls and messages wait 22 min for a first answer")).toBeInTheDocument();
    expect(screen.queryByText("You won more quotes than you lost, 40 to 18")).toBeNull();
    fireEvent.change(box, { target: { value: "xyz" } });
    expect(screen.getByText("No charts match.")).toBeInTheDocument();
  });

  it("says a tapped month in words, and opens the list a row counts", async () => {
    answer();
    const [onList, onLead] = [vi.fn(), vi.fn()];
    show({ onList, onLead });
    fireEvent.click((await screen.findByText("Sam Fixture")).closest("button"));
    expect(onLead).toHaveBeenLastCalledWith("l2");
    fireEvent.click(await screen.findByRole("button", { name: "Nov: 24 won, 10 lost" }));
    expect(screen.getByText("Nov: 24 won, 10 lost")).toBeInTheDocument();
    for (const [words, list] of [["New, not contacted", "new"], ["Call today", "call_today"], ["Follow-up overdue", "follow_up_overdue"], ["Going cold", "going_cold"]]) {
      fireEvent.click((await screen.findByText(words)).closest("button"));
      expect(onList).toHaveBeenLastCalledWith(list);
    }
  });

  it("says charts could not load, keeps the ones that did, and tries again", async () => {
    answer(new Error("down"));
    show();
    expect(await screen.findByRole("alert")).toHaveTextContent("Some charts could not be loaded.");
    expect(await screen.findByText("2 open quotes are worth $100 a month")).toBeInTheDocument();
    expect(screen.queryByText("Unavailable")).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search charts" }), { target: { value: "speed" } });
    expect(screen.queryByText("No charts match.")).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search charts" }), { target: { value: "" } });
    answer();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("You won more quotes than you lost, 40 to 18")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads both again after a save, and keeps the charts when that read fails", async () => {
    answer();
    const readEstimates = vi.fn(async () => ({ rows: OPEN.estimates, truncated: false }));
    show({ readEstimates });
    expect(await screen.findByText("You won more quotes than you lost, 40 to 18")).toBeInTheDocument();
    answer({ ...FEED, buckets: [bucket("2026-12-01", "2026-12-25", 41, 18, 22)] });
    act(seen.saved);
    expect(await screen.findByText("You won more quotes than you lost, 41 to 18")).toBeInTheDocument();
    expect(readEstimates).toHaveBeenCalledTimes(2);
    answer(new Error("down"));
    act(seen.saved);
    await waitFor(() => expect(readEstimates).toHaveBeenCalledTimes(3));
    expect(screen.getByText("You won more quotes than you lost, 41 to 18")).toBeInTheDocument();
    expect(screen.queryByText("Some charts could not be loaded.")).toBeNull();
  });

  it("shows the last charts at once to someone coming back, faded until they are read again, and not after a save", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "token" });
    answer();
    show();
    await screen.findByText("You won more quotes than you lost, 40 to 18");
    cleanup();
    adminFetch.mockImplementation(() => new Promise(() => {}));
    const { container } = show();
    expect(screen.getByText("You won more quotes than you lost, 40 to 18")).toBeInTheDocument();
    expect(container.querySelector("[aria-busy=true]")).toBeInTheDocument();
    cleanup();
    clearAdminReadCache(); // what any save does
    show();
    expect(screen.queryByText("You won more quotes than you lost, 40 to 18")).toBeNull();
    vi.unstubAllGlobals();
  });
});
