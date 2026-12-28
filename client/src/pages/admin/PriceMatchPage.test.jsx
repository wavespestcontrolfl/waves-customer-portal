// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { adminFetch, refresh } = vi.hoisted(() => ({
  adminFetch: vi.fn(),
  refresh: { callback: null },
}));

vi.mock("../../utils/admin-fetch", () => ({ adminFetch }));
vi.mock("../../hooks/useVisiblePageRefresh", () => ({
  default: (callback, options) => {
    refresh.callback = callback;
    refresh.options = options;
  },
}));

// The week above the drafts and the earlier emails below read their own routes and have their own tests.
vi.mock("../../components/admin/PriceMatchWeek", () => ({ default: () => null }));
vi.mock("../../components/admin/PriceMatchHistory", () => ({
  default: ({ moved }) => <div data-testid="earlier" data-moved={moved} />,
}));

import PriceMatchPage from "./PriceMatchPage";

function draft(id, subject) {
  return {
    id,
    subject,
    status: "pending",
    included_count: 1,
    created_at: "2026-09-24T12:00:00.000Z",
    recipient: "rep@example.test",
    matches: [],
    html: `<p>${subject}</p>`,
  };
}

function list(drafts) {
  return { drafts };
}

// The question before a send or a dismiss. Its yellow button carries the action's name.
const question = () => screen.getByRole("dialog");
const answer = (name) => fireEvent.click(within(question()).getByRole("button", { name }));
const posts = () => adminFetch.mock.calls.filter(([, options]) => options?.method === "POST");

beforeEach(() => {
  adminFetch.mockReset();
  refresh.callback = null;
  window.scrollTo = vi.fn(); // a pop-up holds the page still; jsdom has no scrolling
});

afterEach(cleanup);

it("clears the selected draft and detail when a poll removes it", async () => {
  const first = draft("draft-a", "Draft A");
  let listReads = 0;
  adminFetch.mockImplementation((path) => {
    if (path === "/admin/price-match/drafts?status=active") {
      listReads += 1;
      return Promise.resolve(list(listReads === 1 ? [first] : []));
    }
    if (path === "/admin/price-match/drafts/draft-a") {
      return Promise.resolve({ draft: first });
    }
    throw new Error(`Unexpected request: ${path}`);
  });

  render(<PriceMatchPage />);
  expect(
    await screen.findByRole("button", { name: "Send to rep…" }),
  ).toBeInTheDocument();

  await act(async () => refresh.callback());

  expect(
    screen.getByText("Select a draft to review what will be sent."),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Send to rep…" })).toBeNull();
  expect(screen.queryByText("Draft A")).toBeNull();
});

it("reconciles a completed poll against the operator's latest selection", async () => {
  const first = draft("draft-a", "Draft A");
  const second = draft("draft-b", "Draft B");
  let resolvePoll;
  let listReads = 0;
  adminFetch.mockImplementation((path) => {
    if (path === "/admin/price-match/drafts?status=active") {
      listReads += 1;
      if (listReads === 1) return Promise.resolve(list([first, second]));
      return new Promise((resolve) => {
        resolvePoll = resolve;
      });
    }
    if (path === "/admin/price-match/drafts/draft-a") {
      return Promise.resolve({ draft: first });
    }
    if (path === "/admin/price-match/drafts/draft-b") {
      return Promise.resolve({ draft: second });
    }
    throw new Error(`Unexpected request: ${path}`);
  });

  render(<PriceMatchPage />);
  expect(await screen.findByRole("heading", { name: "Draft A" })).toBeInTheDocument();

  let poll;
  act(() => {
    poll = refresh.callback();
  });
  await waitFor(() => expect(listReads).toBe(2));

  fireEvent.click(screen.getByText("Draft B"));
  expect(await screen.findByRole("heading", { name: "Draft B" })).toBeInTheDocument();

  await act(async () => {
    resolvePoll(list([second]));
    await poll;
  });

  expect(screen.getByRole("heading", { name: "Draft B" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Draft B/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(screen.getByRole("button", { name: "Send to rep…" })).toBeInTheDocument();
});

it("clears a recovered poll error without hiding an action failure", async () => {
  let failRead = false;
  adminFetch.mockImplementation((path, options) => {
    if (options?.method === "POST") {
      return Promise.reject(new Error("Synthetic scan failure"));
    }
    if (path === "/admin/price-match/drafts?status=active") {
      return failRead
        ? Promise.reject(new Error("Synthetic read failure"))
        : Promise.resolve(list([]));
    }
    throw new Error(`Unexpected request: ${path}`);
  });

  render(<PriceMatchPage />);
  expect(await screen.findByText("No drafts waiting.")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Preview scan" }));
  expect(await screen.findByText("Synthetic scan failure")).toBeInTheDocument();

  failRead = true;
  await act(async () => refresh.callback());
  expect(screen.getByText("Synthetic read failure")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();

  failRead = false;
  await act(async () => refresh.callback());
  expect(screen.queryByText("Synthetic read failure")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(screen.getByText("Synthetic scan failure")).toBeInTheDocument();
});

it("refreshes a selected draft that remains in the list and removes obsolete actions", async () => {
  const pending = draft("draft-a", "Draft A");
  const sending = { ...pending, status: "sending", claimed_at: new Date().toISOString() };
  let current = pending;
  adminFetch.mockImplementation((path) => Promise.resolve(
    path.includes("?status=") ? list([current]) : { draft: current },
  ));
  render(<PriceMatchPage />);
  expect(await screen.findByRole("button", { name: "Send to rep…" })).toBeInTheDocument();
  current = sending;
  await act(async () => refresh.callback());
  expect(screen.getByRole("heading", { name: "Draft A" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Send to rep…" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  expect(screen.getAllByText("Sending")).toHaveLength(2);
});

it("does not let an older detail poll overwrite a newer one", async () => {
  const pending = draft("draft-a", "Draft A");
  const sent = { ...pending, status: "sent" };
  let detailReads = 0;
  let resolveOld;
  adminFetch.mockImplementation((path) => {
    if (path.includes("?status=")) return Promise.resolve(list([pending]));
    detailReads += 1;
    if (detailReads === 2) return new Promise(resolve => { resolveOld = resolve; });
    return Promise.resolve({ draft: detailReads === 1 ? pending : sent });
  });
  render(<PriceMatchPage />);
  await screen.findByRole("button", { name: "Send to rep…" });
  let older;
  act(() => { older = refresh.callback(); });
  await waitFor(() => expect(detailReads).toBe(2));
  await act(async () => refresh.callback());
  expect(screen.queryByRole("button", { name: "Send to rep…" })).toBeNull();
  await act(async () => { resolveOld({ draft: pending }); await older; });
  expect(screen.queryByRole("button", { name: "Send to rep…" })).toBeNull();
  expect(within(screen.getByLabelText("Draft review")).getAllByText("Sent")).toHaveLength(2);
});

it("ignores a detail poll after the operator selects another draft", async () => {
  const first = draft("draft-a", "Draft A");
  const second = draft("draft-b", "Draft B");
  let reads = 0;
  let resolveOld;
  adminFetch.mockImplementation((path) => {
    if (path.includes("?status=")) return Promise.resolve(list([first, second]));
    if (path.endsWith("draft-b")) return Promise.resolve({ draft: second });
    if (++reads === 1) return Promise.resolve({ draft: first });
    return new Promise(resolve => { resolveOld = resolve; });
  });
  render(<PriceMatchPage />);
  await screen.findByRole("heading", { name: "Draft A" });
  let older;
  act(() => { older = refresh.callback(); });
  await waitFor(() => expect(reads).toBe(2));
  fireEvent.click(screen.getByText("Draft B"));
  await screen.findByRole("heading", { name: "Draft B" });
  await act(async () => { resolveOld({ draft: first }); await older; });
  expect(screen.getByRole("heading", { name: "Draft B" })).toBeInTheDocument();
});

it("keeps an in-flight poll from changing the draft while the send question is open", async () => {
  const pending = draft("draft-a", "Draft A");
  let reads = 0;
  let resolvePoll;
  adminFetch.mockImplementation((path) => {
    if (path.includes("?status=")) return Promise.resolve(list([pending]));
    if (++reads === 1) return Promise.resolve({ draft: pending });
    return new Promise(resolve => { resolvePoll = resolve; });
  });
  render(<PriceMatchPage />);
  await screen.findByRole("button", { name: "Send to rep…" });
  let poll;
  act(() => { poll = refresh.callback(); });
  await waitFor(() => expect(reads).toBe(2));
  fireEvent.click(screen.getByRole("button", { name: "Send to rep…" }));
  expect(refresh.options.enabled).toBe(false); // no new poll starts under the question
  await act(async () => {
    resolvePoll({ draft: { ...pending, subject: "Changed after confirmation" } });
    await poll;
  });
  expect(screen.getByRole("heading", { name: "Draft A" })).toBeInTheDocument();
  expect(within(question()).getByText("Email this price-match request to rep@example.test?")).toBeInTheDocument();
  expect(posts()).toHaveLength(0);
});

it("does not restore stale detail while a dismiss action is in flight", async () => {
  const pending = draft("draft-a", "Draft A");
  let detailReads = 0;
  let resolvePoll;
  let resolveDismiss;
  let dismissed = false;
  adminFetch.mockImplementation((path, options) => {
    if (options?.method === "POST") return new Promise(resolve => { resolveDismiss = resolve; });
    if (path.includes("?status=")) return Promise.resolve(list(dismissed ? [] : [pending]));
    if (++detailReads === 1) return Promise.resolve({ draft: pending });
    return new Promise(resolve => { resolvePoll = resolve; });
  });
  render(<PriceMatchPage />);
  await screen.findByRole("button", { name: "Dismiss" });
  let poll;
  act(() => { poll = refresh.callback(); });
  await waitFor(() => expect(detailReads).toBe(2));
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await act(async () => answer("Dismiss"));
  await act(async () => {
    resolvePoll({ draft: { ...pending, subject: "Stale poll result" } });
    await poll;
  });
  expect(screen.getByRole("heading", { name: "Draft A" })).toBeInTheDocument();
  dismissed = true;
  await act(async () => { resolveDismiss({ ok: true }); });
  expect(await screen.findByText("Draft dismissed.")).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Draft A" })).toBeNull();
});

it("never exposes the prior draft when a poll supersedes and fails a selection read", async () => {
  const first = draft("draft-a", "Draft A");
  const second = draft("draft-b", "Draft B");
  let secondReads = 0;
  let finishSelection;
  adminFetch.mockImplementation((path) => {
    if (path.includes("?status=")) return Promise.resolve(list([first, second]));
    if (path.endsWith("draft-a")) return Promise.resolve({ draft: first });
    if (++secondReads === 1) return new Promise(resolve => { finishSelection = resolve; });
    return Promise.reject(new Error("Detail temporarily unavailable"));
  });
  render(<PriceMatchPage />);
  await screen.findByRole("heading", { name: "Draft A" });
  fireEvent.click(screen.getByText("Draft B"));
  await waitFor(() => expect(secondReads).toBe(1));
  await act(async () => refresh.callback());
  expect(screen.getByText("Couldn't load this draft.")).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Draft A" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Send to rep…" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  await act(async () => { finishSelection({ draft: second }); });
  expect(screen.getByRole("button", { name: /Draft B/ })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("heading", { name: "Draft A" })).toBeNull();
});

it("opens the newest waiting draft when the screen opens, and no other one by itself later", async () => {
  const first = draft("draft-a", "Draft A");
  const second = draft("draft-b", "Draft B");
  let waiting = [first, second];
  adminFetch.mockImplementation((path, options) => {
    if (options?.method === "POST") { waiting = [second]; return Promise.resolve({ ok: true }); }
    if (path.includes("?status=")) return Promise.resolve(list(waiting));
    return Promise.resolve({ draft: path.endsWith("draft-a") ? first : second });
  });
  render(<PriceMatchPage />);
  expect(await screen.findByRole("heading", { name: "Draft A" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Draft A/ })).toHaveAttribute("aria-pressed", "true");

  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  answer("Dismiss");
  expect(await screen.findByText("Draft dismissed.")).toBeInTheDocument();
  // The next one waits for a tap: its Send button must not appear where the last one was.
  expect(screen.getByRole("button", { name: /Draft B/ })).toHaveAttribute("aria-pressed", "false");
  expect(screen.queryByRole("heading", { name: "Draft B" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Send to rep…" })).toBeNull();
});

it("says a failed read once, and never calls it an empty list", async () => {
  let fail = true;
  adminFetch.mockImplementation(() => (fail ? Promise.reject(new Error("Synthetic read failure")) : Promise.resolve(list([]))));
  render(<PriceMatchPage />);
  expect(await screen.findByText("Synthetic read failure")).toBeInTheDocument();
  expect(screen.queryByText("No drafts waiting.")).toBeNull();

  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("No drafts waiting.")).toBeInTheDocument();
  expect(screen.queryByText("Synthetic read failure")).toBeNull();
});

it("says the email went to the address saved on the draft, not the one configured now", async () => {
  const waiting = { ...draft("draft-a", "Draft A"), recipient: "saved@example.test" };
  let sent = false;
  adminFetch.mockImplementation((path, options) => {
    if (options?.method === "POST") { sent = true; return Promise.resolve({ ok: true, draft: { ...waiting, status: "sent" } }); }
    if (path.includes("?status=")) return Promise.resolve(list(sent ? [] : [waiting]));
    return Promise.resolve({ draft: waiting });
  });
  render(<PriceMatchPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Send to rep…" }));
  expect(within(question()).getByText("Email this price-match request to saved@example.test?")).toBeInTheDocument();
  answer("Send");
  expect(await screen.findByText("Price-match request sent to saved@example.test.")).toBeInTheDocument();
  expect(posts()).toEqual([["/admin/price-match/drafts/draft-a/send", { method: "POST" }]]);
});

it("reads a draft again when its first read failed", async () => {
  let fail = true;
  adminFetch.mockImplementation((path) => {
    if (path.includes("?status=")) return Promise.resolve(list([draft("draft-a", "Draft A")]));
    return fail ? Promise.reject(new Error("Synthetic read failure")) : Promise.resolve({ draft: draft("draft-a", "Draft A") });
  });
  render(<PriceMatchPage />);
  expect(await screen.findByText("Couldn't load this draft.")).toBeInTheDocument();
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("heading", { name: "Draft A" })).toBeInTheDocument();
  expect(screen.queryByText("Couldn't load this draft.")).toBeNull();
});

it("offers to free a stuck send only when its claim is older than ten minutes, as the server does", async () => {
  const stuck = (minutes) => ({ ...draft("draft-s", "Draft S"), status: "sending", claimed_at: minutes == null ? null : new Date(Date.now() - minutes * 60000).toISOString() });
  let current = stuck(9);
  adminFetch.mockImplementation((path) => Promise.resolve(path.includes("?status=") ? list([current]) : { draft: current }));
  render(<PriceMatchPage />);
  expect(await screen.findByText(/Reset becomes available in ~1m/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Reset" })).toBeNull();

  current = stuck(null); // no claim time: the server refuses, so the screen does not offer it
  await act(async () => { await refresh.callback(); });
  expect(screen.getByText(/a send may be in progress/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Reset" })).toBeNull();

  current = stuck(11);
  await act(async () => { await refresh.callback(); });
  expect(screen.getByRole("button", { name: "Reset" })).toBeInTheDocument();
});

it("sends nothing until the question is answered yes: Cancel, Escape and a tap outside leave the draft waiting", async () => {
  const waiting = draft("draft-a", "Draft A");
  adminFetch.mockImplementation((path) => Promise.resolve(path.includes("?status=") ? list([waiting]) : { draft: waiting }));
  render(<PriceMatchPage />);
  const send = await screen.findByRole("button", { name: "Send to rep…" });
  const leave = [
    () => answer("Cancel"),
    () => fireEvent.keyDown(document, { key: "Escape" }),
    () => fireEvent.click(question().firstChild), // the dimmed page around the question
  ];
  for (const way of leave) {
    fireEvent.click(send);
    expect(question()).toBeInTheDocument();
    await act(async () => way());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(send).toBeEnabled();
    expect(refresh.options.enabled).toBe(true);
  }
  expect(posts()).toHaveLength(0);
});

it("sends once for one yes: a second tap on Send while it is asked or sent does nothing more", async () => {
  const waiting = draft("draft-a", "Draft A");
  let finishSend;
  adminFetch.mockImplementation((path, options) => {
    if (options?.method === "POST") return new Promise((resolve) => { finishSend = resolve; });
    return Promise.resolve(path.includes("?status=") ? list([waiting]) : { draft: waiting });
  });
  render(<PriceMatchPage />);
  const send = await screen.findByRole("button", { name: "Send to rep…" });
  await act(async () => { fireEvent.click(send); fireEvent.click(send); }); // both taps land before the screen redraws
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(send).toBeDisabled(); // the one question still holds the draft
  expect(refresh.options.enabled).toBe(false);
  fireEvent.click(send); // behind the question
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  const yes = within(question()).getByRole("button", { name: "Send" });
  await act(async () => { fireEvent.click(yes); fireEvent.click(yes); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(send).toBeDisabled();
  expect(send).toHaveAttribute("aria-busy", "true"); // the pending send shows on its own button
  expect(screen.getByRole("button", { name: "Dismiss" })).toBeDisabled();
  fireEvent.click(send);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(posts()).toEqual([["/admin/price-match/drafts/draft-a/send", { method: "POST" }]]);
  await act(async () => { finishSend({ ok: true, draft: { ...waiting, status: "sent" } }); });
  expect(send).toBeEnabled();
});

it("starts nothing when the draft was read again under the question: the yes was for the earlier read", async () => {
  const waiting = draft("draft-a", "Draft A");
  adminFetch.mockImplementation((path) => Promise.resolve(path.includes("?status=") ? list([waiting]) : { draft: { ...waiting } }));
  render(<PriceMatchPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Send to rep…" }));
  await act(async () => { await refresh.callback(); }); // a read that slipped in under the open question
  await act(async () => answer("Send"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(posts()).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Send to rep…" })).toBeEnabled();
});

it("asks before a dismiss and says what it costs; a reset is not asked", async () => {
  const waiting = draft("draft-a", "Draft A");
  const stuck = { ...draft("draft-s", "Draft S"), status: "sending", claimed_at: new Date(Date.now() - 11 * 60000).toISOString() };
  adminFetch.mockImplementation((path, options) => {
    if (options?.method === "POST") return Promise.resolve({ ok: true });
    if (path.includes("?status=")) return Promise.resolve(list([waiting, stuck]));
    return Promise.resolve({ draft: path.endsWith("draft-a") ? waiting : stuck });
  });
  render(<PriceMatchPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
  expect(within(question()).getByText("Dismiss this draft? Its items stay off new drafts for 90 days, unless the saving grows by 3 cents on the dollar.")).toBeInTheDocument();
  await act(async () => answer("Cancel"));
  expect(posts()).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: /Draft S/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Reset" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(await screen.findByText("Draft reset to pending for re-review.")).toBeInTheDocument();
  expect(posts()).toEqual([["/admin/price-match/drafts/draft-s/reset", { method: "POST" }]]);
});

it("asks before dismissing a send that may have gone out, too", async () => {
  const tried = { ...draft("draft-t", "Draft T"), status: "sending", claimed_at: new Date(Date.now() - 11 * 60000).toISOString(), send_attempted_at: new Date().toISOString() };
  adminFetch.mockImplementation((path, options) => {
    if (options?.method === "POST") return Promise.resolve({ draft: { ...tried, status: "dismissed" } });
    return Promise.resolve(path.includes("?status=") ? list([tried]) : { draft: tried });
  });
  render(<PriceMatchPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
  expect(posts()).toHaveLength(0);
  answer("Dismiss");
  expect(await screen.findByText("Draft dismissed.")).toBeInTheDocument();
  expect(posts()).toEqual([["/admin/price-match/drafts/draft-t/dismiss", { method: "POST" }]]);
});

it("tells the earlier emails to read again when a draft leaves the waiting list, and only then", async () => {
  const first = draft("draft-a", "Draft A");
  const second = draft("draft-b", "Draft B");
  let waiting = [first];
  adminFetch.mockImplementation((path, options) => {
    if (options?.method === "POST") { waiting = [second]; return Promise.resolve({ ok: true }); }
    if (path.includes("?status=")) return Promise.resolve(list(waiting));
    return Promise.resolve({ draft: path.endsWith("draft-a") ? first : second });
  });
  render(<PriceMatchPage />);
  await screen.findByRole("heading", { name: "Draft A" });
  const moved = () => screen.getByTestId("earlier").getAttribute("data-moved");
  expect(moved()).toBe("0"); // the first list is not a move

  waiting = [first, second]; // a scan made a new draft: nothing left the list
  await act(async () => { await refresh.callback(); });
  expect(moved()).toBe("0");

  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  answer("Dismiss");
  expect(await screen.findByText("Draft dismissed.")).toBeInTheDocument();
  await waitFor(() => expect(moved()).toBe("1"));

  waiting = []; // a scan took the other one off
  await act(async () => { await refresh.callback(); });
  await waitFor(() => expect(moved()).toBe("2"));
});

it("reads only the waiting drafts: the filter buttons are gone", async () => {
  adminFetch.mockImplementation(() => Promise.resolve(list([])));
  render(<PriceMatchPage />);
  expect(await screen.findByText("No drafts waiting.")).toBeInTheDocument();
  expect(adminFetch.mock.calls.map(([path]) => path)).toEqual(["/admin/price-match/drafts?status=active"]);
  for (const name of ["Active", "Sent", "Dismissed", "All"]) expect(screen.queryByRole("button", { name })).toBeNull();
});
