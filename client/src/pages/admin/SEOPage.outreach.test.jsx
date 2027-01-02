// @vitest-environment jsdom
// Links > Outreach and Agent: what the stage buttons reach, the words on each row, and that what is sent never changes.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import SEOPage from "./SEOPage";

vi.mock("./SEODashboardPage", () => ({ default: () => <div>SEO dashboard fixture</div> }));

const AGENT = "/admin/backlink-agent";
const BOARD = `${AGENT}/prospects`;
const reply = (body, status = 200) => ({ ok: status < 400, status, statusText: "", json: async () => body, clone() { return this; } });

// answers: path → body, or (url, options) => body. An address with no answer gets {}.
function answer(answers) {
  fetch.mockImplementation(async (input, options = {}) => {
    const url = new URL(String(input), "http://localhost");
    const found = answers[url.pathname.replace(/^\/api/, "")];
    const body = typeof found === "function" ? found(url, options) : found;
    return body?.status >= 400 ? reply({ error: body.error }, body.status) : reply(body || {});
  });
}
const sent = () =>
  fetch.mock.calls
    .filter(([, options]) => options?.method && options.method !== "GET")
    .map(([input, options]) => [options.method, String(input).replace(/^\/api/, ""), options.body === undefined ? undefined : JSON.parse(options.body)]);

const open = (tab) =>
  render(
    <MemoryRouter initialEntries={[`/admin/seo?view=backlinks&linksTab=${tab}`]}>
      <SEOPage />
    </MemoryRouter>,
  );

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "seo-test", role: "admin", name: "SEO operator" }));
  vi.stubGlobal("fetch", vi.fn(async () => reply({})));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Outreach stage buttons", () => {
  const STAGES = [
    ["Contacting", "negotiating"],
    ["Progress", "placed"],
    ["Unindexed", "live"],
    ["Indexed", "indexed"],
    ["Lost", "lost"],
    ["Parked", "awaiting_owner"],
  ];
  // The server answers 100 rows for an address, best priority first, and the page asks for no second hundred.
  const stored = [
    ...Array.from({ length: 120 }, (_, i) => ({ id: `p${i}`, target_domain: `busy-${i}.example.org`, link_type: "editorial", status: "prospect" })),
    ...STAGES.map(([, status]) => ({ id: status, target_domain: `${status.replace("_", "-")}.example.org`, link_type: "resource", status })),
  ];
  const board = (url) => {
    const status = url.searchParams.get("status");
    return { items: stored.filter((p) => !status || p.status === status).slice(0, 100) };
  };

  // The ruling that search may replace buttons asks for proof that it finds the same records. Here it does not, so the
  // buttons stay until the search reads every prospect.
  it.each(STAGES)("%s reaches a prospect that searching the whole list does not", async (label, status) => {
    answer({ [BOARD]: board });
    open("prospects");
    const site = `${status.replace("_", "-")}.example.org`;
    const search = await screen.findByRole("searchbox", { name: "Search prospects" });
    for (const typed of [label, status, site]) {
      fireEvent.change(search, { target: { value: typed } });
      expect(screen.queryByText(site)).not.toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(await screen.findByText(site)).toBeInTheDocument();
  });
});

describe("Outreach rows", () => {
  const row = (extra) => ({ id: "r1", target_domain: "one.example.org", link_type: "guest_post", status: "awaiting_owner", indexing_status: "not_checked", ...extra });
  const show = async (items, stats) => {
    answer({ [BOARD]: { items }, [`${BOARD}/stats`]: stats });
    open("prospects");
    await screen.findByText(items[0].target_domain);
  };

  it("writes codes in words and leaves a blank where nothing is known", async () => {
    await show([row()]);
    const table = screen.getByRole("table", { name: "Prospects" });
    expect(within(table).getByText("Guest post")).toBeInTheDocument();
    expect(within(table).getByText("Awaiting owner")).toBeInTheDocument();
    expect(table).not.toHaveTextContent(/guest_post|awaiting_owner|not_checked|\u2014/);
  });

  it("says whether a link is followed and indexed", async () => {
    await show([row({ status: "live", is_dofollow: false, indexing_status: "crawled_not_indexed", domain_rating: 0 })]);
    const cells = within(screen.getByRole("table", { name: "Prospects" })).getAllByRole("cell");
    const cell = (label) => cells.find((c) => c.dataset.label === label).textContent;
    expect([cell("Follow"), cell("Indexed"), cell("DR")]).toEqual(["No", "Crawled only", "0"]);
  });

  it("shows no tile for a count of nothing, and no rate before a link is live", async () => {
    await show([row()], { total: 1, byStatus: { awaiting_owner: 1 }, indexingRate: 0 });
    expect(await screen.findByText("Prospects")).toBeInTheDocument();
    for (const label of ["Placed", "Live", "Indexing rate"]) expect(screen.queryByText(label)).not.toBeInTheDocument();
  });

  it("still shows a 0% indexing rate once a link is live", async () => {
    await show([row({ status: "live" })], { total: 1, byStatus: { live: 1 }, indexingRate: 0 });
    expect(await screen.findByText("0%")).toBeInTheDocument();
  });

  it("saves the stored codes, not the words on the list", async () => {
    answer({ [BOARD]: { items: [row()] } });
    open("prospects");
    await screen.findByText("one.example.org");
    fireEvent.click(screen.getAllByRole("button", { name: /Add prospect/ })[0]);
    const type = (name, value) => fireEvent.change(screen.getByRole("textbox", { name }), { target: { value } });
    type("Prospect URL", "https://new.example.org");
    type("Target page", "https://ours.example.org/page");
    const kind = screen.getByRole("combobox", { name: "Link type" });
    expect(within(kind).getByRole("option", { name: "Guest post" })).toHaveValue("guest_post");
    fireEvent.change(kind, { target: { value: "guest_post" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Priority" }), { target: { value: "high" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()).toEqual([["POST", BOARD, {
      target_url: "https://new.example.org", live_url: "", target_page: "https://ours.example.org/page",
      anchor_planned: "", link_type: "guest_post", priority: "high",
    }]]);
  });
});

describe("Outreach approvals", () => {
  const draft = {
    id: 5, target_domain: "publisher.example", link_type: "guest_post", outreach_to_email: "editor@publisher.example",
    outreach_subject: "Synthetic subject", outreach_body: "Synthetic body", draft_hash: "hash-1",
    recipient_review: { kind: "ambiguous", lookup_hash: "look-1", matched: [{ source: "lead" }] },
  };
  const show = async (pending) => {
    answer({ [BOARD]: { items: [] }, [`${BOARD}/outreach/pending`]: pending });
    open("prospects");
    fireEvent.click(await screen.findByRole("button", { name: "Approval" }));
  };

  it("holds the send until the recipient match is acknowledged, then sends exactly what the card showed", async () => {
    await show({ gateOn: true, rateLimit: { cap: 10, sentToday: 0 }, items: [draft] });
    const send = await screen.findByRole("button", { name: "Approve & send" });
    expect(screen.getByText("Outreach is on")).toBeInTheDocument();
    expect(screen.getByText("Sent today (ET): 0/10")).toBeInTheDocument();
    expect(screen.getByText("Drafts awaiting approval (1)")).toBeInTheDocument();
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(send);
    await waitFor(() => expect(sent()).toEqual([["POST", `${BOARD}/5/outreach/send`, { draft_hash: "hash-1", reviewed_lookup_hash: "look-1" }]]));
  });

  it("never offers a send to a customer", async () => {
    await show({ gateOn: true, items: [{ ...draft, recipient_review: { kind: "customer", lookup_hash: "look-2", matched: [{ source: "lead" }] } }] });
    expect(await screen.findByRole("button", { name: "Approve & send" })).toBeDisabled();
  });

  it("records the answer to an unsure send as before", async () => {
    await show({ gateOn: true, items: [], needsReconcile: [{ ...draft, follow_up: true }] });
    fireEvent.click(await screen.findByRole("button", { name: "It sent" }));
    await waitFor(() => expect(sent()).toEqual([["POST", `${BOARD}/5/outreach/reconcile`, { outcome: "sent", follow_up: true }]]));
  });
});

describe("Links agent", () => {
  const stats = { total: 0 };
  const registry = (d) => ({ items: [{ id: 7, domain: "registry.example.org", agent_state: "ready_to_acquire", source: "list_import", ...d }] });

  it("leaves out an empty queue, a count of no URLs and the owner queue's zero", async () => {
    answer({ [`${AGENT}/stats`]: stats, [`${AGENT}/queue`]: { items: [] }, [`${AGENT}/owner-queue`]: { gateOn: false, cards: [] } });
    open("agent");
    const box = await screen.findByRole("textbox", { name: "URLs" });
    await waitFor(() => expect(screen.queryByText("Queue")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByText("Automatic link work is off").length).toBeGreaterThan(0));
    expect(screen.getByText("Owner queue")).toBeInTheDocument();
    expect(screen.queryByText(/0 (cards|URLs)|\(0\)/)).not.toBeInTheDocument();
    fireEvent.change(box, { target: { value: "one.example.org\ntwo.example.org" } });
    expect(screen.getByText("2 URLs")).toBeInTheDocument();
  });

  it("keeps the queue's title when its first read failed, so a failure never looks like an empty queue", async () => {
    answer({ [`${AGENT}/stats`]: stats, [`${AGENT}/queue`]: { status: 503, error: "Synthetic outage" } });
    open("agent");
    expect(await screen.findByText("Some backlink data could not be loaded.")).toBeInTheDocument();
    expect(screen.getByText("Queue")).toBeInTheDocument();
  });

  it("shows only the counts there are, and 0% success once something failed", async () => {
    answer({ [`${AGENT}/stats`]: { total: 3, pending: 1, completed: 0, verified: 0, failed: 2, successRate: 0 } });
    open("agent");
    expect(await screen.findByText("Total queued")).toBeInTheDocument();
    expect(screen.getByText("0%")).toBeInTheDocument();
    for (const label of ["Completed", "Verified"]) expect(screen.queryByText(label)).not.toBeInTheDocument();
  });

  it("writes the registry in words, and a failed registry is not an empty one", async () => {
    answer({ [`${AGENT}/registry`]: registry({ discovery_priority: "owner_seed" }) });
    open("agent");
    const row = (await screen.findByText("registry.example.org")).closest("tr");
    expect(row).toHaveTextContent("Ready to acquire, investigate first");
    expect(row).toHaveTextContent("List import");
    expect(row).not.toHaveTextContent(/\u2014|_|★/);
    cleanup();

    answer({ [`${AGENT}/registry`]: { status: 503, error: "Registry outage" } });
    open("agent");
    expect(await screen.findByText("Registry outage")).toBeInTheDocument();
    expect(screen.queryByText("No domains found")).not.toBeInTheDocument();
  });

  it("sends the same requests from its shorter buttons", async () => {
    answer({ [`${AGENT}/stats`]: { total: 1, pending: 1 } });
    open("agent");
    await screen.findByText("Total queued");
    const press = (name) => fireEvent.click(screen.getByRole("button", { name }));
    press("Process queue");
    press("Check X");
    press("Check email");
    press("Preview investigator");
    await waitFor(() => expect(screen.getByRole("button", { name: "Investigate" })).toBeEnabled());
    press("Investigate");
    fireEvent.change(screen.getByRole("textbox", { name: "URLs" }), { target: { value: "one.example.org" } });
    press("Add to queue");
    fireEvent.change(screen.getByRole("textbox", { name: "Opportunities" }), { target: { value: "two.example.org" } });
    press("Add to registry");
    await waitFor(() => expect(sent()).toHaveLength(7));
    expect(sent()).toEqual([
      ["POST", `${AGENT}/process`, { limit: 3 }],
      ["POST", `${AGENT}/poll`, {}],
      ["POST", `${AGENT}/verify-emails`, {}],
      ["POST", `${AGENT}/registry/jobs/investigate`, { dryRun: true }],
      ["POST", `${AGENT}/registry/jobs/investigate`, { dryRun: false }],
      ["POST", `${AGENT}/queue`, { urls: ["https://one.example.org"] }],
      ["POST", `${AGENT}/opportunities/bulk`, { text: "two.example.org", source: "list_import", dryRun: false }],
    ]);
  });

  it("saves a spending limit in cents, as typed", async () => {
    const field = "max_auto_purchase_cents";
    const policy = { gateOn: false, stored: { [field]: 2500 }, fields: { [field]: { type: "int", min: 0 } } };
    answer({ [`${AGENT}/policy`]: (_url, options) => (options.method === "PATCH" ? { changed: [field] } : policy) });
    open("agent");
    const box = await screen.findByDisplayValue("2500");
    fireEvent.change(box, { target: { value: "3000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save 1 change" }));
    await waitFor(() => expect(sent()).toEqual([["PATCH", `${AGENT}/policy`, { [field]: "3000" }]]));
  });
});
