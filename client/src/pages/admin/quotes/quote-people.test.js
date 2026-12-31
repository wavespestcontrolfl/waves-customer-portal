import { describe, expect, it, vi } from "vitest";
import { buttonOrder, draftHold, eventTime, followUpOwed, groupPeople, isOpenEstimate, isUrgent, lastEvent, orderPeople } from "./quote-people";

const lead = (id, extra) => ({ id, status: "new", first_contact_at: "2026-12-20T15:00:00Z", ...extra });
const estimate = (id, extra) => ({ id, status: "sent", createdAt: "2026-12-20T15:00:00Z", sentAt: "2026-12-21T16:30:00Z", ...extra });
const group = (parts) => groupPeople({ leads: [], openLeads: [], found: [], estimates: [], ...parts });

describe("who is one person", () => {
  it.each([
    ["the lead's own link", { estimate_id: "e1" }, {}],
    ["the estimate's lead", {}, { leadId: "l1" }],
    ["one customer", { customer_id: "c1" }, { customerId: "c1" }],
    ["one phone, written two ways", { phone: "+19415550101" }, { customerPhone: "(941) 555-0101" }],
  ])("joins a lead and an estimate by %s", (_how, l, e) => {
    const rows = [estimate("e1", e)];
    const people = group({ leads: [lead("l1", l)], found: rows, estimates: rows });
    expect(people).toHaveLength(1);
    expect(people[0].estimate.id).toBe("e1");
  });

  it("keeps two customers who share a phone apart, and two people with no phone", () => {
    const phone = { customerPhone: "+19415550101" };
    const rows = [estimate("e1", { ...phone, customerId: "c1" }), estimate("e2", { ...phone, customerId: "c2" }), estimate("e3"), estimate("e4")];
    expect(group({ leads: [lead("l1", { phone: "+19415550101", customer_id: "c1" })], found: rows, estimates: rows })).toHaveLength(4);
  });

  it("gives an estimate to a lead by phone only when one person has that phone", () => {
    const phone = { phone: "+19415550101" };
    const rows = [estimate("e1", { customerPhone: "+19415550101" })];
    const keys = (leads) => group({ leads, openLeads: leads, found: rows, estimates: rows }).map((p) => [p.key, p.estimate?.id]);
    const [ann, bea] = [lead("l1", { ...phone, first_name: "Ann" }), lead("l2", { ...phone, first_name: "Bea" })];
    for (const leads of [[ann, bea], [bea, ann], [ann, bea, ann]]) expect(keys(leads)).toContainEqual(["phone:9415550101", "e1"]);
    // Someone who asked twice is one person.
    expect(keys([ann, lead("l3", { ...phone, first_name: "ann" })])).toContainEqual(["lead:l1", "e1"]);
  });

  it("puts every open lead of a person in one row, and speaks for the lead whose estimate is out", () => {
    const ann = { phone: "+19415550101", first_name: "Ann", last_name: "Lee" };
    const leads = [lead("new", { ...ann, first_contact_at: "2026-12-22T15:00:00Z" }), lead("quoted", { ...ann, first_name: "ann", estimate_id: "e1", status: "estimate_viewed" })];
    const [person, ...rest] = group({ leads, openLeads: leads, found: [estimate("e1")], estimates: [estimate("e1")] });
    expect(rest).toEqual([]);
    expect([person.lead.id, person.leads.map((l) => l.id)]).toEqual(["quoted", ["quoted", "new"]]);
    expect(group({ leads })[0].lead.id).toBe("new");
    // One customer whose name was misheard on a later call keeps the full name.
    const heard = [lead("l1", { customer_id: "c1", first_name: "Bob", first_contact_at: "2026-12-23T15:00:00Z" }), lead("l2", { ...ann, customer_id: "c1" })];
    expect(group({ leads: heard }).map((p) => p.lead.id)).toEqual(["l2"]);
    // Finding one of their leads finds the person, with the others.
    expect(group({ leads: [leads[0]], openLeads: leads })[0].leads).toHaveLength(2);
  });

  it.each([
    ["one name, no phone", {}, {}],
    ["one name on two phones", { phone: "+19415550101" }, { phone: "+19415550102" }],
    ["one name and phone, two customers", { phone: "+19415550101", customer_id: "c1" }, { phone: "+19415550101", customer_id: "c2" }],
    ["one lead closed", { phone: "+19415550101", status: "lost" }, { phone: "+19415550101" }],
  ])("keeps two leads apart: %s", (_why, a, b) => {
    const name = { first_name: "Ann", last_name: "Lee" };
    expect(group({ leads: [lead("l1", { ...name, ...a }), lead("l2", { ...name, ...b })] })).toHaveLength(2);
  });

  it("joins two groups when a later lead belongs to both, in any order", () => {
    const ann = { first_name: "Ann", last_name: "Lee" };
    const a = lead("a", { ...ann, phone: "+19415550101", customer_id: "c1" });
    const b = lead("b", { ...ann, phone: "+19415550102" });
    const c = lead("c", { ...ann, phone: "+19415550102", customer_id: "c1" });
    for (const order of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
      expect(group({ leads: order }).map((p) => p.leads.length)).toEqual([3]);
    }
  });

  it("never joins two customers through a lead that has none", () => {
    const ann = { phone: "+19415550101", first_name: "Ann", last_name: "Lee" };
    const leads = [lead("a", { ...ann, customer_id: "c1" }), lead("none", ann), lead("b", { ...ann, customer_id: "c2" })];
    for (const order of [leads, [...leads].reverse(), [leads[1], leads[0], leads[2]]]) {
      const people = group({ leads: order });
      expect(people).toHaveLength(2);
      for (const p of people) expect(new Set(p.leads.map((l) => l.customer_id).filter(Boolean)).size).toBe(1);
    }
  });

  it("puts every estimate of a person in one row, and speaks for the one that is open", () => {
    const rows = [estimate("lost", { customerId: "c1", status: "declined", createdAt: "2026-12-24T15:00:00Z" }), estimate("open", { customerId: "c1" })];
    const [person, ...rest] = group({ found: [rows[1]], estimates: rows });
    expect(rest).toEqual([]);
    expect(person.estimates).toHaveLength(2);
    expect(person.estimate.id).toBe("open");
  });

  it("shows only who was found, with their open lead", () => {
    const rows = [estimate("e1", { customerId: "c1" }), estimate("e2", { customerId: "c2" })];
    const people = group({ openLeads: [lead("l1", { customer_id: "c1" }), lead("l2")], found: [rows[0]], estimates: rows });
    expect(people.map((p) => p.key)).toEqual(["lead:l1"]);
  });
});

// The rule for one person, written the slow and plain way: every lead against every group before it (#12044).
function plainGroups(leads) {
  const open = (l) => !["won", "lost", "unresponsive", "disqualified", "duplicate", "handled"].includes(l.status);
  const phone = (l) => { const d = String(l.phone || "").replace(/\D/g, "").slice(-10); return d.length === 10 ? d : ""; };
  const name = (l) => [l.first_name, l.last_name].filter(Boolean).join(" ").toLowerCase();
  const customers = (group) => new Set(group.map((l) => l.customer_id).filter(Boolean)).size;
  const same = (a, b) => {
    if (a.customer_id && a.customer_id === b.customer_id) return true;
    return Boolean(phone(a)) && phone(a) === phone(b) && Boolean(name(a)) && name(a) === name(b);
  };
  let groups = [];
  for (const l of leads) {
    let mine = [l];
    const others = [];
    for (const theirs of groups) {
      const joins = open(l) && open(theirs[0]) && theirs.some((other) => same(other, l)) && customers([...theirs, ...mine]) < 2;
      if (joins) mine = [...theirs, ...mine];
      else others.push(theirs);
    }
    groups = [...others, mine];
  }
  return groups;
}

describe("who is one person, in a long list", () => {
  const ids = (leads) => group({ leads, openLeads: leads }).map((p) => [p.key, p.leads.map((l) => l.id)]);

  it("puts a lead that fits two customers with the first of them, and leaves the second alone", () => {
    const ann = { phone: "+19415550101", first_name: "Ann", last_name: "Lee" };
    const leads = [lead("a", { ...ann, customer_id: "c1" }), lead("b", { ...ann, customer_id: "c2" }), lead("none", ann)];
    expect(ids(leads)).toEqual([["lead:a", ["a", "none"]], ["lead:b", ["b"]]]);
  });

  it("finds the same people, in the same order, as comparing every lead with every group", () => {
    let seed = 7;
    const upTo = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const pick = (...of) => of[upTo(of.length)];
    const seen = { joined: 0, closed: 0, customersApart: 0 };
    for (let list = 0; list < 1500; list += 1) {
      const size = 1 + upTo(5);
      const leads = Array.from({ length: 2 + upTo(18) }, (_, i) => lead(`l${i}`, {
        first_name: pick("Ann", "ann", "Bea", null), last_name: "Lee", status: pick("new", "contacted", "estimate_sent", "lost"),
        customer_id: pick(null, null, `c${upTo(size)}`), phone: pick(null, "555", `+1941555010${upTo(size)}`, `(941) 555-010${upTo(size)}`),
      }));
      const groups = plainGroups(leads);
      const expected = [...new Set(leads.map((l) => groups.find((g) => g.includes(l))))].map((g) => [`lead:${g[0].id}`, g.map((l) => l.id)]);
      expect(ids(leads)).toEqual(expected);
      if (groups.some((g) => g.length > 2)) seen.joined += 1;
      if (leads.some((l) => l.status === "lost")) seen.closed += 1;
      if (new Set(leads.map((l) => l.customer_id).filter(Boolean)).size > 1) seen.customersApart += 1;
    }
    for (const lists of Object.values(seen)) expect(lists).toBeGreaterThan(300);
  });

  it("looks at each lead's phone as often in a long list as in a short one", () => {
    const looksPerLead = (size) => {
      let looks = 0;
      const leads = Array.from({ length: size }, (_, i) => {
        const l = lead(`l${i}`, { first_name: "Ann" });
        Object.defineProperty(l, "phone", { get() { looks += 1; return String(9415550000 + i); } });
        return l;
      });
      expect(ids(leads)).toHaveLength(size);
      return looks / size;
    };
    expect(looksPerLead(400)).toBe(looksPerLead(20));
  });
});

it("lists what is still open: a draft goes with a closed lead, a win stays until it has a visit", () => {
  expect(isOpenEstimate({ status: "draft", leadStatus: "contacted" })).toBe(true);
  expect(isOpenEstimate({ status: "draft", leadStatus: "lost" })).toBe(false);
  expect(isOpenEstimate({ status: "sent", leadStatus: "lost" })).toBe(true);
  expect(isOpenEstimate({ status: "accepted", needsScheduling: true })).toBe(true);
  for (const e of [{ status: "accepted" }, { status: "expired" }, { status: "declined" }, { status: "sent", archivedAt: "2026-12-01" }]) expect(isOpenEstimate(e)).toBe(false);
});

describe("what happened last", () => {
  const now = Date.parse("2026-12-26T12:00:00Z");
  it.each([
    [{ first_contact_at: "2026-12-25T23:18:00Z" }, null, "Asked Dec 25, 6:18 PM"],
    [{ response_time_minutes: 12 }, null, "Answered Dec 20, 10:12 AM"],
    [{}, {}, "Sent Dec 21, 11:30 AM, not opened"],
    [{}, { viewedAt: "2026-12-24T20:05:00Z", viewCount: 1 }, "Opened Dec 24, 3:05 PM"],
    [{}, { viewedAt: "2026-12-23T20:05:00Z", lastViewedAt: "2026-12-25T21:50:00Z", viewCount: 3 }, "Opened 3 times, last Dec 25, 4:50 PM"],
    [{}, { lastCalledAt: "2026-12-25T14:42:00Z" }, "Called Dec 25, 9:42 AM"],
    [{}, { lastCallOutcome: { outcome: "no_answer", at: "2026-12-25T14:42:00Z" } }, "No answer, Dec 25, 9:42 AM"],
    [{}, { lastCalledAt: "2027-01-05T14:42:00Z" }, "Sent Dec 21, 11:30 AM, not opened"], // a time still ahead has not happened
  ])("%j %j reads %s", (l, e, text) => {
    expect(lastEvent([lead("l1", l)], e ? [estimate("e1", e)] : [], now).text).toBe(text);
  });
});

it("writes every row's time as eventTime does, all year, without a new date formatter for each", () => {
  const rows = Array.from({ length: 800 }, (_, i) => estimate(`e${i}`, { sentAt: new Date(Date.UTC(2025, 0, 1) + i * 11.7 * 3600000).toISOString(), createdAt: null }));
  const format = vi.spyOn(Date.prototype, "toLocaleString");
  const people = group({ found: rows, estimates: rows });
  const formatters = format.mock.calls.length;
  format.mockRestore();
  expect(people.map((p) => p.last.text)).toEqual(rows.map((e) => `Sent ${eventTime(e.sentAt)}, not opened`));
  expect(formatters).toBe(0);
});

describe("the follow-up still owed", () => {
  const due = "2026-12-22T22:00:00Z"; // 5 PM ET
  it.each([
    ["nobody acted", {}, {}, due],
    ["the estimate went out earlier that day", {}, { sentAt: "2026-12-22T15:00:00Z" }, undefined],
    ["the estimate went out before a later callback", {}, { sentAt: "2026-12-21T15:00:00Z" }, due],
    ["the call that set it", { response_time_minutes: 5 }, {}, due],
    ["they answered a call after it", { last_called_at: "2026-12-23T15:00:00Z" }, {}, undefined],
    ["staff texted after it", {}, { sentAt: null, lastStaffFollowUpAt: "2026-12-23T15:00:00Z" }, undefined],
  ])("%s", (_why, l, e, owed) => {
    const estimates = Object.keys(e).length ? [estimate("e1", e)] : [];
    expect(followUpOwed({ leads: [lead("l1", { next_follow_up_at: due, ...l })], estimates })).toBe(owed);
  });
  it("is the first of a person's", () => {
    const leads = ["2026-12-24T15:00:00Z", due].map((at, i) => lead(`l${i}`, { next_follow_up_at: at }));
    expect(followUpOwed({ leads, estimates: [] })).toBe(due);
  });
});

it("orders by what happened last, by amount when asked, and Call today by who waited longest", () => {
  const person = (key, at, monthlyTotal) => ({ key, last: { at }, estimate: { status: "viewed", viewedAt: new Date(at).toISOString(), monthlyTotal } });
  const people = [person("old", 1e12, 90), person("new", 2e12, 40)];
  const keys = (typed) => orderPeople(people, typed).map((p) => p.key);
  expect(keys({ list: "all" })).toEqual(["new", "old"]);
  expect(keys({ list: "all", sort: "amount-desc" })).toEqual(["old", "new"]);
  expect(keys({ list: "call_today" })).toEqual(["old", "new"]);
});

it("says and orders by the latest event on any of a person's estimates", () => {
  const [older, newer] = [estimate("older", { customerId: "c1", createdAt: "2026-12-01T15:00:00Z", viewedAt: "2026-12-23T15:00:00Z" }), estimate("newer", { customerId: "c1", createdAt: "2026-12-10T15:00:00Z" })];
  const other = estimate("other", { customerId: "c2", sentAt: "2026-12-22T15:00:00Z" });
  const people = orderPeople(groupPeople({ leads: [], found: [older, newer, other], estimates: [older, newer, other] }));
  expect(people.map((p) => p.estimate.id)).toEqual(["newer", "other"]);
  expect(people[0].last.text).toMatch(/^Opened/);
});

it("puts the next step first and history last", () => {
  const first = (e) => buttonOrder({ estimate: e })[0];
  expect(first(null)).toBe("call");
  expect(first({ status: "draft" })).toBe("send");
  expect(first({ status: "sent", viewCount: 0 })).toBe("call");
  expect(first({ status: "viewed", viewCount: 1 })).toBe("text");
  expect(first({ status: "viewed", viewCount: 3 })).toBe("book");
  expect(first({ status: "sent", archivedAt: "2026-12-01" })).toBe("unarchive");
  for (const status of ["draft", "sent", "viewed", "accepted", "declined", "expired"]) expect(buttonOrder({ estimate: { status } }).at(-1)).toBe("history");
});

it("holds a draft that is not ready, in plain words, only on the lead it belongs to", () => {
  const held = (reason) => lead("l1", { estimate_id: "e1", estimate_preview: { sendReady: false, quoteRequiredReason: reason } });
  const draft = estimate("e1", { status: "draft" });
  expect(draftHold(held("large_pool_cage"), draft)).toBe("Large pool cage");
  expect(draftHold(held("lawn_treatment_not_picked"), draft)).toBe("Pick lawn treatment");
  expect(draftHold(held("some_new_reason"), draft)).toBe("Some new reason");
  expect(draftHold(held(null), draft)).toBe("Check draft");
  expect(draftHold(lead("l1", { estimate_id: "e1", estimate_preview: { sendReady: true } }), draft)).toBe("");
  expect(draftHold(held("large_pool_cage"), estimate("e2", { status: "draft" }))).toBe("");
});

it("is urgent for an urgent lead or a flagged estimate that is still open", () => {
  expect(isUrgent({ leads: [lead("l1", { urgency: "urgent" })], estimates: [] })).toBe(true);
  expect(isUrgent({ leads: [], estimates: [estimate("e1", { isPriority: true })] })).toBe(true);
  expect(isUrgent({ leads: [], estimates: [estimate("e1", { isPriority: true, status: "declined" })] })).toBe(false);
});
