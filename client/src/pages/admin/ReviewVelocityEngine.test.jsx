// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render as mount,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import ReviewVelocityEngine, { batchSaid, decisionLine } from "./ReviewVelocityEngine";

const render = (ui) => mount(ui, { wrapper: MemoryRouter });
const response = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const customer = {
  id: "customer-17",
  name: "Taylor Example",
  firstName: "Taylor",
  phone: "+19415550117",
  city: "Sarasota",
  locationId: "sarasota",
  lastService: "General Pest Control",
  lastServiceDate: "2026-09-10T12:00:00.000Z",
  lifetimeRevenue: 840,
  askCount: 0,
  sendable: true,
  cadenceable: true,
  eligibilityReasons: [],
};

const charts = {
  unit: "month", unfinished: true, buckets: [{ start: "2026-11-01", end: "2026-11-30", reviews: 2 }, { start: "2026-12-01", end: "2026-12-26", reviews: 4 }],
  steps: { sent: 12, opened: 6, rated: 4, reviewed: 3 }, texts: [{ key: null, sent: 12, reviewed: 3 }],
  offices: [{ id: "sarasota", name: "Sarasota", reviews: 4 }, { id: "venice", name: "Venice", reviews: 2 }],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shows review code scans by office and badge once the counting rows exist, and card scans from the first scan on", async () => {
  let reviewCodeScans = null;
  let cardScans = { cards: 336, scans: 0, windowScans: 0, days: 90 };
  vi.stubGlobal("fetch", vi.fn((input) => Promise.resolve(response(
    String(input).includes("outreach-analytics") ? { reviewCodeScans, cardScans } : { customers: [], items: [] },
  ))));
  const { unmount } = render(<ReviewVelocityEngine />);
  expect(await screen.findByText("To ask")).toBeInTheDocument();
  // Cards that were never scanned and codes that are not counted yet show no figure.
  expect(screen.queryByText(/scans/i)).toBeNull();
  unmount();

  reviewCodeScans = { days: 90, scans: 3, offices: [{ name: "Parrish", scans: 3 }, { name: "Venice", scans: 0 }], badges: [{ tech: "sample", scans: 1 }] };
  cardScans = { cards: 336, scans: 4, windowScans: 1, days: 90 };
  render(<ReviewVelocityEngine />);
  // The 90 days are part of each label, not a caption under it.
  expect(await screen.findByText("Code scans, last 90 days")).toBeInTheDocument();
  expect(screen.getByText("Parrish 3 · from badges: Sample 1")).toBeInTheDocument();
  expect(screen.getByText("Card scans, last 90 days").nextElementSibling).toHaveTextContent(/^1$/);
  expect(screen.getByText("4 all-time")).toBeInTheDocument();
});

it("tells the page whose login it is, and the Never asked list refuses any login but the owner's", async () => {
  let catchUpList = false;
  vi.stubGlobal("fetch", vi.fn((input) => Promise.resolve(
    String(input).includes("catch-up")
      ? (catchUpList ? response({ days: 180, more: false, customers: [] }) : response({ error: "This list is limited to the owner account." }, 403))
      : response({ customers: [], items: [], catchUpList }),
  )));
  const onOwnerList = vi.fn();
  const { unmount } = render(<ReviewVelocityEngine view="never-asked" onOwnerList={onOwnerList} />);
  expect(await screen.findByText(/This list is limited to the owner account/)).toBeInTheDocument();
  expect(onOwnerList).toHaveBeenLastCalledWith(false);
  unmount();

  catchUpList = true;
  render(<ReviewVelocityEngine view="never-asked" onOwnerList={onOwnerList} />);
  expect(await screen.findByText("Never asked for a review: 0")).toBeInTheDocument();
  expect(onOwnerList).toHaveBeenLastCalledWith(true);
});

it("shows the last service on its own calendar day, and only filters a row can match", async () => {
  // The office works in Eastern time; a visit day arrives as that day's first moment in UTC.
  vi.stubEnv("TZ", "America/New_York");
  vi.stubGlobal("fetch", vi.fn((input) => Promise.resolve(response(
    String(input).includes("outreach-candidates")
      ? { customers: [{ ...customer, lastServiceDate: "2026-12-20T00:00:00.000Z" }] }
      : { items: [] },
  ))));
  try {
    render(<ReviewVelocityEngine view="pipeline" />);
    const row = (await screen.findByText("Taylor Example")).closest("tr");
    expect(within(row).getByText(/^12\/20\/2026 · /)).toBeInTheDocument();
    // A row is the customer with their office, the last service and whether they were asked.
    expect(screen.getAllByRole("columnheader").map((th) => th.textContent)).toEqual(["", "Customer", "Last service", "Asked", "Actions"]);
    expect(within(row).getByText("Sarasota")).toBeInTheDocument();
    expect(row).not.toHaveTextContent(/unknown|Not Contacted|Asked|—/);
    expect(within(row).queryByRole("progressbar")).toBeNull();
    for (const name of ["Hot", "To ask", "Asked"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
    // No row is ever marked reviewed or as an issue, so neither is offered as a filter.
    expect(screen.getByRole("button", { name: "Reminded" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reviewed" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Issues" })).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("a row flags a low last rating and says how often the customer was asked", async () => {
  vi.stubGlobal("fetch", vi.fn((input) => Promise.resolve(response(
    String(input).includes("outreach-candidates")
      ? { customers: [
          { ...customer, id: "customer-low", name: "Riley Low", sentiment: "issue", askCount: 2 },
          { ...customer, id: "customer-fine", name: "Jordan Fine", sentiment: "happy" },
        ] }
      : { items: [] },
  ))));
  render(<ReviewVelocityEngine view="pipeline" />);
  const low = (await screen.findByText("Riley Low")).closest("tr");
  expect(within(low).getByText("Low rating")).toBeInTheDocument();
  expect(within(low).getByText("Asked 2×")).toBeInTheDocument();
  expect(screen.getByText("Jordan Fine").closest("tr")).not.toHaveTextContent(/Low rating|happy|Asked/);
});

describe("the Requests page", () => {
  it("shows a failed scans read with a Retry, while the charts and To ask stay usable", async () => {
    let scansDown = true;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("outreach-candidates")) return response({ customers: [customer], reviewSequencesEnabled: true });
      if (path.includes("/reviews/charts")) return response(charts);
      if (path.includes("outreach-analytics")) return scansDown ? response({ error: "Synthetic outage" }, 503) : response({});
      return response({ items: [] });
    }));
    render(<ReviewVelocityEngine />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Scans could not be loaded: Synthetic outage");
    expect(await screen.findByText("December brought the most new reviews, 4 of 6")).toBeInTheDocument();
    expect(screen.getByText("25% of asks go to Google")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("To ask").parentElement).toHaveTextContent("1"));
    scansDown = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("a tap on an office opens the customers to ask", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => response(String(url).includes("/reviews/charts") ? charts : { customers: [], items: [] })));
    const onOpenPipeline = vi.fn();
    render(<ReviewVelocityEngine onOpenPipeline={onOpenPipeline} />);
    fireEvent.click(await screen.findByRole("button", { name: /Venice/ }));
    expect(onOpenPipeline).toHaveBeenCalled();
  });
});

describe("Review outreach interactions", () => {
  it("opens the shared customer sheet and preserves the edited template payload", async () => {
    const fetch = vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (
        options.method === "POST" &&
        path.endsWith("/admin/reviews/send-request")
      ) {
        return response({ success: true });
      }
      if (path.includes("outreach-candidates")) {
        return response({
          customers: [customer],
          reviewSequencesEnabled: true,
        });
      }
      if (path.includes("outreach-analytics")) {
        return response({
          funnel: {},
          googleByLocation: [],
          byChannel: [],
          byTemplate: [],
        });
      }
      return response({ items: [] });
    });
    vi.stubGlobal("fetch", fetch);

    render(<ReviewVelocityEngine view="pipeline" />);
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(([url]) =>
          String(url).includes("outreach-candidates"),
        ),
      ).toBe(true),
    );
    const row = (await screen.findByText("Taylor Example")).closest("tr");
    fireEvent.click(within(row).getByRole("button", { name: "Open" }));

    const sheet = await screen.findByRole("dialog", {
      name: "Review outreach for Taylor Example",
    });
    fireEvent.change(within(sheet).getByRole("combobox"), {
      target: { value: "resolution_check" },
    });
    fireEvent.change(
      within(sheet).getByRole("textbox", { name: "Message" }),
      {
        target: { value: "Hi Taylor, checking that everything is resolved." },
      },
    );
    fireEvent.click(
      within(sheet).getByRole("button", { name: "Send" }),
    );

    await waitFor(() => {
      const write = fetch.mock.calls.find(
        ([url, options]) =>
          String(url).endsWith("/admin/reviews/send-request") &&
          options?.method === "POST",
      );
      expect(write).toBeTruthy();
      expect(JSON.parse(write[1].body)).toEqual({
        customerId: "customer-17",
        serviceType: "General Pest Control",
        techName: null,
        templateId: "resolution_check",
        body: "Hi Taylor, checking that everything is resolved.",
      });
    });
  });
});

describe("review-ask hold decisions (GATE_REVIEW_ASK_TECH_VOICE)", () => {
  it("names a repeat hold with the held text and the earlier step it repeats", () => {
    const line = decisionLine({
      decision: {
        reason: "ask_held_repeat",
        plannedAt: "2026-10-09T14:00:00.000Z",
        detail: { step: 1, heldBody: "How are the ants?", earlierQuote: "How are the ants doing", earlierStep: 0 },
      },
    }, true);
    expect(line).toContain("Ask held: the drafted text repeated an earlier one");
    expect(line).toContain('Held text: "How are the ants?" repeats text 1: "How are the ants doing"');
  });

  it("says a paused cadence in plain words, never by a switch name", () => {
    const off = decisionLine({ decision: {} }, false);
    expect(off).toBe("Paused: cadences are switched off");
    const unread = decisionLine({ parked: true }, null);
    expect(unread).toContain("or their state could not be read");
    expect(unread).toContain("Once on, the held last text is sent or cleared");
    expect(`${off} ${unread}`).not.toMatch(/GATE_|gate/i);
  });

  it("never shows a stored reason, and says so when a text's outcome is unknown", () => {
    const line = decisionLine({ decision: { reason: "some_new_reason", nextEvalAt: "2026-10-09T14:00:00.000Z", ownerAction: "none" } }, true);
    expect(line).toMatch(/^Checks again .* · Waiting$/);
    expect(decisionLine({ stranded: true }, false)).toBe("It is not known if the last text went out. Check this customer's texts.");
    expect(decisionLine({ staleRetire: true }, true)).toMatch(/it will not send/);
  });

  it("names a payment hold and what it saw", () => {
    const line = decisionLine({
      decision: { reason: "payment_hold", nextEvalAt: "2026-10-04T14:00:00.000Z", detail: { step: 1, hold: "overdue_invoice", heldSince: "2026-10-03T14:00:00.000Z" } },
    }, true);
    expect(line).toContain("Held: the customer has an overdue bill or a recent payment reminder");
    expect(line).toMatch(/Hold: overdue bill since /);
  });

  it("omits legacy email fallback copy even if a historical sequence carried fallbackTickAt", () => {
    const line = decisionLine({
      nextSendTickAt: "2026-12-22T15:00:00.000Z",
      plannedChannel: "sms",
      fallbackTickAt: "2026-12-22T01:00:00.000Z",
      fallbackChannel: "email",
      decision: { reason: "send_window", plannedAt: "2026-12-22T15:00:00.000Z" },
    }, true);
    expect(line).not.toMatch(/falls back to email/i);
  });
});

describe("batchSaid", () => {
  const sent = { ok: true };
  it("counts only a text that went out as sent", () => {
    expect(batchSaid([sent, sent])).toBe("2 review requests sent");
    expect(batchSaid([sent, { ok: true, deferred: true }, { ok: true, queued: true }])).toBe("Review requests: 1 sent · 2 queued");
    expect(batchSaid([{ ok: false, error: "refused" }, { ok: true, deferred: true }])).toBe("Review requests: 0 sent · 1 queued · 1 failed");
  });
});

describe("ReviewVelocityEngine safety and UX fixes", () => {
  const customer2 = {
    ...customer,
    id: "customer-22",
    name: "Jordan Venice",
    firstName: "Jordan",
    phone: "+19415550122",
    city: "Venice",
    locationId: "venice",
    sendable: true,
    cadenceable: true,
  };
  const customerIneligible = {
    ...customer,
    id: "customer-33",
    name: "Alex Blocked",
    firstName: "Alex",
    phone: "+19415550133",
    city: "Sarasota",
    locationId: "sarasota",
    sendable: false,
    cadenceable: false,
    eligibilityReasons: ["in_sequence"],
  };

  it("Pipeline Send requires confirmation, blocks double-click, allows the next ask after delivery, and guards Cadence double-click", async () => {
    let resolveSend;
    let resolveCadence;
    const sendPosts = [];
    const cadencePosts = [];
    vi.stubGlobal("fetch", vi.fn((url, options = {}) => {
      const path = String(url);
      if (options.method === "POST" && path.endsWith("/admin/reviews/send-request")) {
        sendPosts.push(JSON.parse(options.body));
        return new Promise((resolve) => {
          resolveSend = () => resolve(response({ success: true }));
        });
      }
      if (options.method === "POST" && path.endsWith("/admin/reviews/outreach/start-sequence")) {
        cadencePosts.push(JSON.parse(options.body));
        return new Promise((resolve) => {
          resolveCadence = () => resolve(response({ started: 1, results: [{ started: true }] }));
        });
      }
      if (path.includes("outreach-candidates")) {
        return Promise.resolve(response({ customers: [customer], reviewSequencesEnabled: true }));
      }
      if (path.includes("outreach-analytics")) {
        return Promise.resolve(response({ funnel: {}, googleByLocation: [], byChannel: [], byTemplate: [], velocity: [] }));
      }
      return Promise.resolve(response({ items: [] }));
    }));

    render(<ReviewVelocityEngine view="pipeline" />);
    const row = (await screen.findByText("Taylor Example")).closest("tr");

    // Clicking Send opens confirm dialog — no POST yet.
    fireEvent.click(within(row).getByRole("button", { name: "Send" }));
    expect(sendPosts).toEqual([]);
    const dialog = await screen.findByRole("dialog", { name: "Send review request?" });
    expect(dialog).toHaveTextContent("Taylor Example");

    // Confirming fires one POST; double-clicking confirm is blocked.
    const sendSmsBtn = within(dialog).getByRole("button", { name: "Send text" });
    fireEvent.click(sendSmsBtn);
    fireEvent.click(sendSmsBtn);
    await waitFor(() => expect(sendPosts).toHaveLength(1));
    resolveSend();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // After delivery the next ask needs no wait (owner 2026-12-26); it still asks for confirmation first.
    await waitFor(() =>
      expect(within(row).getByRole("button", { name: "Send" })).toBeEnabled(),
    );
    expect(sendPosts).toHaveLength(1);

    // Cadence double-click only fires one POST while in flight.
    const cadenceBtn = within(row).getByRole("button", { name: "Cadence" });
    fireEvent.click(cadenceBtn);
    fireEvent.click(cadenceBtn);
    await waitFor(() => expect(cadencePosts).toHaveLength(1));
    expect(within(row).getByRole("button", { name: "Starting…" })).toBeDisabled();
    resolveCadence();
    await waitFor(() => expect(within(row).queryByRole("button", { name: "Starting…" })).toBeNull());
  });

  it("open CustomerDrawer updates live after sending and explains no control under it", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (options.method === "POST" && path.endsWith("/admin/reviews/send-request")) {
        return response({ success: true });
      }
      if (path.includes("outreach-candidates")) {
        return response({ customers: [customer], reviewSequencesEnabled: true });
      }
      if (path.includes("outreach-analytics")) {
        return response({ funnel: {}, googleByLocation: [], byChannel: [], byTemplate: [], velocity: [] });
      }
      return response({ items: [] });
    }));

    render(<ReviewVelocityEngine view="pipeline" />);
    const row = (await screen.findByText("Taylor Example")).closest("tr");
    fireEvent.click(within(row).getByRole("button", { name: "Open" }));

    const sheet = await screen.findByRole("dialog", { name: "Review outreach for Taylor Example" });
    // The office sits in the header; nothing explains the template box, and no row holds a none-yet value.
    expect(sheet).toHaveTextContent("(941) 555-0117 · Sarasota office");
    expect(sheet).not.toHaveTextContent(/is what sends|private recovery inbox|Never|unknown|Stage|google\.com/);
    expect(within(sheet).queryByText("Asked")).toBeNull();

    // Sending a review ask updates the still-open drawer live, and the next ask needs no wait.
    const sendBtn = within(sheet).getByRole("button", { name: "Send" });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(sheet).toHaveTextContent(/Asked\s*1×, last /));
    await waitFor(() => expect(within(sheet).getByRole("button", { name: "Send" })).toBeEnabled());
    expect(sheet).not.toHaveTextContent(/last 30 days/);
  });

  it("the sheet warns before a review ask to a customer whose last rating was low, not before a private check-in", async () => {
    vi.stubGlobal("fetch", vi.fn((input) => Promise.resolve(response(
      String(input).includes("outreach-candidates")
        ? { customers: [{ ...customer, sentiment: "issue", lifetimeRevenue: 0 }], reviewSequencesEnabled: true }
        : { items: [] },
    ))));
    render(<ReviewVelocityEngine view="pipeline" />);
    fireEvent.click(within((await screen.findByText("Taylor Example")).closest("tr")).getByRole("button", { name: "Open" }));
    const sheet = await screen.findByRole("dialog", { name: "Review outreach for Taylor Example" });
    expect(sheet).toHaveTextContent(/Last rating\s*Low/);
    expect(sheet).not.toHaveTextContent(/Revenue|issue/);
    expect(within(sheet).getByText("Their last rating was low.")).toBeInTheDocument();
    fireEvent.change(within(sheet).getByRole("combobox", { name: "Template" }), { target: { value: "resolution_check" } });
    expect(within(sheet).queryByText("Their last rating was low.")).toBeNull();
    expect(within(sheet).getByRole("button", { name: "Cadence" })).toBeInTheDocument();
  });

  it("a row whose Send is greyed says why, and Activity rows carry no glyph or stored word", async () => {
    vi.stubGlobal("fetch", vi.fn((input) => Promise.resolve(response(
      String(input).includes("outreach-candidates")
        ? { customers: [customerIneligible, { ...customer, id: "customer-out", name: "Sam Optedout", sendable: false, eligibilityReasons: ["sms_opted_out"] }] }
        : { items: [
            { type: "sent", message: "Review request sent to Sam Feed (sms, manual)", at: "2026-12-22T15:00:00.000Z" },
            { type: "reviewed", message: "Sam Feed was sent to Google (promoter)", at: "2026-12-23T15:00:00.000Z" },
          ] },
    ))));
    const { rerender } = render(<ReviewVelocityEngine view="pipeline" />);
    const blocked = (await screen.findByText("Alex Blocked")).closest("tr");
    expect(within(blocked).getByRole("button", { name: "Send" })).toBeDisabled();
    expect(blocked).toHaveTextContent("Already in an active cadence");
    expect(screen.getByText("Sam Optedout").closest("tr")).toHaveTextContent("Opted out of review texts");
    rerender(<ReviewVelocityEngine view="log" />);
    expect(await screen.findByText("Review request sent to Sam Feed (text, by staff)")).toBeInTheDocument();
    expect(screen.getByText("Sam Feed was sent to Google")).toBeInTheDocument();
    expect(screen.queryByText(/^[→★#]$/)).toBeNull();
  });

  it("Select All is controlled, BatchModal filters by sendable and reloads analytics/activity once at end, and Dashboard GBP card filters Pipeline by location", async () => {
    const fetchSpy = vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (options.method === "POST" && path.endsWith("/admin/reviews/send-request")) {
        return response({ success: true });
      }
      if (path.includes("outreach-candidates")) {
        return response({
          customers: [customer, customer2, customerIneligible],
          reviewSequencesEnabled: true,
        });
      }
      if (path.includes("outreach-analytics")) {
        return response({});
      }
      if (path.includes("/reviews/charts")) return response(charts);
      return response({ items: [] });
    });
    vi.stubGlobal("fetch", fetchSpy);

    // The Reviews page holds the open view; this stands in for it.
    function Engine() {
      const [view, setView] = React.useState("dashboard");
      return <ReviewVelocityEngine view={view} onOpenPipeline={() => setView("pipeline")} />;
    }
    render(<Engine />);

    // Clicking the Venice bar navigates to Pipeline filtered to Venice only.
    fireEvent.click(await screen.findByText("Venice"));
    expect(await screen.findByText("Jordan Venice")).toBeInTheDocument();
    expect(screen.queryByText("Taylor Example")).toBeNull();

    // Clear location filter back to All locations.
    fireEvent.change(screen.getByLabelText("Filter by location"), { target: { value: "all" } });
    expect(await screen.findByText("Taylor Example")).toBeInTheDocument();
    expect(screen.getByText("Alex Blocked")).toBeInTheDocument();

    // Select All checks header switch; clicking Clear unchecks it.
    const selectAll = screen.getByLabelText("Select all customers");
    fireEvent.click(selectAll);
    expect(selectAll).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(selectAll).not.toBeChecked();

    // Toggling or double-clicking a row switch never opens the customer drawer.
    const firstRow = screen.getByText("Taylor Example").closest("tr");
    const rowSwitch = within(firstRow).getByRole("switch");
    fireEvent.doubleClick(rowSwitch);
    expect(screen.queryByRole("dialog")).toBeNull();

    // Select all 3 (2 sendable + 1 ineligible with phone) and run Batch send.
    fireEvent.click(selectAll);
    fireEvent.click(screen.getByRole("button", { name: "Batch send" }));
    const modal = await screen.findByRole("dialog", { name: "Batch send review requests" });
    expect(modal).toHaveTextContent("Text a review request to 2 customers? 1 selected customer cannot be asked and is skipped.");

    const analyticsBefore = fetchSpy.mock.calls.filter(([u]) => String(u).includes("outreach-analytics")).length;
    const activityBefore = fetchSpy.mock.calls.filter(([u]) => String(u).includes("outreach-activity")).length;

    fireEvent.click(within(modal).getByRole("button", { name: "Send to 2" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Only the 2 sendable customers received POSTs (Alex Blocked was skipped).
    const sentIds = fetchSpy.mock.calls
      .filter(([u, o]) => String(u).endsWith("/admin/reviews/send-request") && o?.method === "POST")
      .map(([, o]) => JSON.parse(o.body).customerId);
    expect(sentIds.sort()).toEqual(["customer-17", "customer-22"]);

    // Analytics & activity reloaded ONCE at the end (not once per item).
    const analyticsAfter = fetchSpy.mock.calls.filter(([u]) => String(u).includes("outreach-analytics")).length;
    const activityAfter = fetchSpy.mock.calls.filter(([u]) => String(u).includes("outreach-activity")).length;
    expect(analyticsAfter - analyticsBefore).toBe(1);
    expect(activityAfter - activityBefore).toBe(1);
  });

  it("a batch says what really went out, and keeps the customers it could not text ticked", async () => {
    const customer3 = { ...customer, id: "customer-44", name: "Casey Third", firstName: "Casey", phone: "+19415550144" };
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (options.method === "POST" && path.endsWith("/admin/reviews/send-request")) {
        const { customerId } = JSON.parse(options.body);
        // One goes out, one is held for the morning, one is refused.
        if (customerId === "customer-17") return response({ success: true });
        if (customerId === "customer-22") return response({ success: false, deferred: true, message: "Send deferred." }, 202);
        return response({ error: "Customer is archived" }, 409);
      }
      if (path.includes("outreach-candidates")) return response({ customers: [customer, customer2, customer3], reviewSequencesEnabled: true });
      if (path.includes("outreach-analytics")) return response({});
      return response({ items: [] });
    }));
    render(<ReviewVelocityEngine view="pipeline" />);
    const ticked = (name) => within(screen.getByText(name).closest("tr")).getByRole("switch");
    await screen.findByText("Casey Third");

    fireEvent.click(screen.getByLabelText("Select all customers"));
    fireEvent.click(screen.getByRole("button", { name: "Batch send" }));
    const modal = await screen.findByRole("dialog", { name: "Batch send review requests" });
    fireEvent.click(within(modal).getByRole("button", { name: "Send to 3" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Before: the held text counted as sent ("2 sent · 1 failed") and every tick was cleared.
    expect(screen.getByText("Review requests: 1 sent · 1 queued · 1 failed")).toBeInTheDocument();
    expect(ticked("Casey Third")).toBeChecked();
    expect(ticked("Taylor Example")).not.toBeChecked();
    expect(ticked("Jordan Venice")).not.toBeChecked();
  });

  it("handles non-JSON server error responses gracefully instead of crashing with SyntaxError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>Bad Gateway</html>", { status: 502 })));
    render(<ReviewVelocityEngine view="pipeline" />);
    expect(await screen.findByText("Customers could not be loaded.")).toBeInTheDocument();
    // A failed load is never shown as an empty list.
    expect(screen.queryByText("No customers match your filters")).toBeNull();
  });

  it("Pipeline search finds a customer the page did not load, who can be opened and stays out of the unsearched list", async () => {
    const far = { ...customer, id: "customer-900", name: "Harper Faraway", firstName: "Harper", phone: "+19415550900" };
    let down = false;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("outreach-candidates?search=")) {
        return down ? response({ error: "Synthetic outage" }, 503) : response({ customers: path.includes("0900") ? [far] : [] });
      }
      if (path.includes("outreach-candidates")) return response({ customers: [customer], reviewSequencesEnabled: true });
      return response({ items: [] });
    }));
    render(<ReviewVelocityEngine view="pipeline" />);
    await screen.findByText("Taylor Example");
    const search = screen.getByRole("searchbox", { name: "Search customers" });

    fireEvent.change(search, { target: { value: "941-555-0117" } });
    expect(screen.getByText("Taylor Example")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "941-555-0900" } });
    expect(await screen.findByText("Harper Faraway")).toBeInTheDocument();
    expect(screen.queryByText("Taylor Example")).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "" } });
    expect(screen.queryByText("Harper Faraway")).not.toBeInTheDocument();
    expect(screen.getByText("Taylor Example")).toBeInTheDocument();

    down = true;
    fireEvent.change(search, { target: { value: "nobody" } });
    expect(await screen.findByText("All customers could not be loaded: Synthetic outage.")).toBeInTheDocument();
    expect(screen.queryByText("No customers match your filters")).not.toBeInTheDocument();
  });

  it("Pipeline search drops an earlier found customer the server no longer returns", async () => {
    const far = { ...customer, id: "customer-901", name: "Harper Faraway", firstName: "Harper" };
    let eligible = true;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("outreach-candidates?search=")) return response({ customers: eligible ? [far] : [] });
      if (path.includes("outreach-candidates")) return response({ customers: [customer], reviewSequencesEnabled: true });
      return response({ items: [] });
    }));
    render(<ReviewVelocityEngine view="pipeline" />);
    await screen.findByText("Taylor Example");
    const search = screen.getByRole("searchbox", { name: "Search customers" });
    fireEvent.change(search, { target: { value: "harper" } });
    expect(await screen.findByText("Harper Faraway")).toBeInTheDocument();
    eligible = false;
    fireEvent.change(search, { target: { value: "harper f" } });
    expect(await screen.findByText("No customers match your filters")).toBeInTheDocument();
    expect(screen.queryByText("Harper Faraway")).not.toBeInTheDocument();
  });
});
