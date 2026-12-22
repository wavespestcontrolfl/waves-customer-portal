// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import LeadFollowUpPanel from "./LeadFollowUpPanel";

const { callViaBridge } = vi.hoisted(() => ({ callViaBridge: vi.fn() }));
vi.mock("./CallBridgeLink", () => ({ callViaBridge }));

const ID_HOT = "11111111-1111-4111-8111-111111111111";
const ID_DRAFT = "22222222-2222-4222-8222-222222222222";
const ID_CALLER = "33333333-3333-4333-8333-333333333333";

const QUEUE = {
  hotClicks: [{
    bucket: "hot_click", hotClickId: "hc-1", leadId: ID_HOT, name: "Pat Clicker", firstName: "Pat", lastName: "Clicker",
    phone: "+19415550100", email: "pat@example.invalid", city: "Bradenton", serviceLabel: "pest control", tech2Priority: true,
    ctaKind: "quote", clickedAt: "2026-11-30T14:00:00Z", suggestedSms: "Hi Pat, it's Waves — still need a hand with pest control?",
  }],
  staleDrafts: [{
    bucket: "stale_draft", leadId: ID_DRAFT, estimateId: "est-draft-1", name: "Sam Drafter", phone: "+19415550101", city: "Sarasota",
    serviceLabel: "pest control", tech2Priority: true, priced: true, quotedAmount: 440, draftCreatedAt: "2026-11-28T14:00:00Z",
  }],
  quietCallers: [{
    bucket: "quiet_caller", leadId: ID_CALLER, customerId: "cust-3", name: "Alex Caller", firstName: "Alex", lastName: "Caller",
    phone: "+19415550102", email: "", phoneOnly: true, city: "Venice", serviceLabel: "pest control", tech2Priority: true,
    createdAt: "2026-11-26T14:00:00Z", suggestedSms: "Hi Alex, it's Waves — still need a hand with pest control?",
  }],
};

let queue;
let replies;
let requests;
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  queue = QUEUE;
  replies = {};
  requests = [];
  callViaBridge.mockReset();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options = {}) => {
    const path = String(url).split("/followup-queue")[1];
    requests.push({ path, body: options.body ? JSON.parse(options.body) : null });
    return replies[path]?.() || (path === "" ? reply(queue) : reply({ success: true }));
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openPanel(props = {}) {
  const handlers = { navigate: vi.fn(), onMessageLead: vi.fn(), openEstimateSend: vi.fn(), onOpenLead: vi.fn(), ...props };
  render(<LeadFollowUpPanel {...handlers} />);
  await screen.findByTestId("lead-followup-panel");
  return handlers;
}
const rowOf = (kind, id) => within(screen.getByTestId(`${kind}-row-${id}`));
const press = (row, name) => fireEvent.click(row.getByRole("button", { name }));
const sent = (path) => requests.filter((request) => request.path === path);

it("gives every row its own actions", async () => {
  const { onMessageLead, onOpenLead } = await openPanel();
  const names = (row) => row.getAllByRole("button").map((button) => button.textContent);
  expect(names(rowOf("hot-click", ID_HOT))).toEqual(["Call", "Text", "Open lead", "Dismiss"]);
  expect(names(rowOf("stale-draft", ID_DRAFT))).toEqual(["Send quote", "Call", "Open lead", "Dismiss"]);

  const caller = rowOf("quiet-caller", ID_CALLER);
  press(caller, "Text");
  expect(onMessageLead).toHaveBeenCalledWith(
    expect.objectContaining({ id: ID_CALLER, customer_id: "cust-3", phone: "+19415550102" }),
    "Hi Alex, it's Waves — still need a hand with pest control?",
  );
  press(caller, "Call");
  expect(callViaBridge).toHaveBeenCalledWith("+19415550102", "Alex Caller", undefined, "cust-3");
  press(caller, "Open lead");
  expect(onOpenLead).toHaveBeenCalledWith(ID_CALLER);
});

it("asks the server again after a send, and not after Cancel", async () => {
  const openEstimateSend = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 200 });
  await openPanel({ openEstimateSend });
  press(rowOf("stale-draft", ID_DRAFT), "Send quote");
  await waitFor(() => expect(openEstimateSend).toHaveBeenCalledWith("est-draft-1"));
  expect(sent("")).toHaveLength(1);
  queue = { ...QUEUE, staleDrafts: [] };
  press(rowOf("stale-draft", ID_DRAFT), "Send quote");
  await waitFor(() => expect(screen.queryByTestId(`stale-draft-row-${ID_DRAFT}`)).not.toBeInTheDocument());
});

it("opens the builder for a draft without a price", async () => {
  queue = { ...QUEUE, staleDrafts: [{ ...QUEUE.staleDrafts[0], priced: false }] };
  const { navigate } = await openPanel();
  press(rowOf("stale-draft", ID_DRAFT), "Open draft");
  expect(navigate).toHaveBeenCalledWith("/admin/pipeline?tab=new&editEstimateId=est-draft-1");
});

it("removes a dismissed row at once and keeps the other rows", async () => {
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss Pat Clicker" }));
  await waitFor(() => expect(screen.queryByTestId(`hot-click-row-${ID_HOT}`)).not.toBeInTheDocument());
  expect(sent("/dismiss")).toEqual([{ path: "/dismiss", body: { leadId: ID_HOT, bucket: "hot_click", reason: "handled" } }]);
  expect(sent("")).toHaveLength(1);
  expect(screen.getByTestId(`stale-draft-row-${ID_DRAFT}`)).toBeInTheDocument();
});

it("removes every open click of a dismissed lead and keeps the next lead's row", async () => {
  // Codex #10015: a lead can have two open hot clicks; each row needs its own key.
  const [click] = QUEUE.hotClicks;
  queue = {
    ...QUEUE,
    hotClicks: [click, { ...click, hotClickId: "hc-2" }, { ...click, hotClickId: "hc-3", leadId: ID_CALLER, name: "Alex Caller" }],
  };
  await openPanel();
  fireEvent.click(screen.getAllByRole("button", { name: "Dismiss Pat Clicker" })[0]);
  await waitFor(() => expect(screen.queryAllByTestId(`hot-click-row-${ID_HOT}`)).toHaveLength(0));
  expect(screen.getAllByTestId(`hot-click-row-${ID_CALLER}`)).toHaveLength(1);
});

it("says in the row why it was not dismissed and keeps it", async () => {
  replies["/dismiss"] = () => reply({ error: "Lead is busy" }, 409);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss Pat Clicker" }));
  expect(await rowOf("hot-click", ID_HOT).findByRole("alert")).toHaveTextContent("Not dismissed: Lead is busy");
});

it("shows no empty lists when the first load fails, and loads on Try again", async () => {
  replies[""] = () => reply({ error: "Database is down" }, 500);
  render(<LeadFollowUpPanel navigate={vi.fn()} onMessageLead={vi.fn()} openEstimateSend={vi.fn()} onOpenLead={vi.fn()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Database is down");
  expect(screen.queryByText("Hot Clicks")).not.toBeInTheDocument();
  delete replies[""];
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByTestId(`hot-click-row-${ID_HOT}`)).toBeInTheDocument();
});

it("lists no Win-Back leads: the Tuesday and Friday automation sends those emails", async () => {
  queue = { ...QUEUE, winback: [{ bucket: "winback", leadId: "lead-4", name: "Jamie Quiet", email: "jamie@example.invalid", createdAt: "2026-10-15T14:00:00Z" }] };
  await openPanel();
  expect(screen.getAllByRole("region").map((section) => section.getAttribute("aria-label"))).toEqual(["Hot Clicks", "Unsent Drafts", "Quiet Callers"]);
  expect(screen.queryByText("Jamie Quiet")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /send.*email/i })).not.toBeInTheDocument();
});

it("points out the lead that a bell links to", async () => {
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  await openPanel({ pointedLeadId: ID_CALLER });
  expect(scrollIntoView.mock.instances).toEqual([screen.getByTestId(`quiet-caller-row-${ID_CALLER}`)]);
  delete Element.prototype.scrollIntoView;
});
