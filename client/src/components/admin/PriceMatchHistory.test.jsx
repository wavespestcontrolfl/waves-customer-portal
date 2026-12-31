// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../utils/admin-fetch", () => ({ adminFetch }));

import PriceMatchHistory from "./PriceMatchHistory";

// Ids fall as the list goes back in time, as the server reads them.
function earlier(id, more = {}) {
  return {
    id, subject: `Email ${id}`, status: "sent", included_count: 2,
    created_at: "2026-09-24T12:00:00.000Z", sent_at: "2026-09-25T10:02:00.000Z", dismissed_at: null, ...more,
  };
}
const full = (line) => ({ ...line, recipient: "rep@example.test", matches: [], html: `<p>${line.subject}</p>` });
const page = (ids, more) => ({ drafts: ids.map((id) => earlier(id)), more });
const lines = () => screen.getAllByRole("button", { name: /^Email/ }).map((line) => /Email \d+/.exec(line.textContent)[0]);
const paths = () => adminFetch.mock.calls.map(([path]) => path);
const TOP = "/admin/price-match/drafts?status=history&limit=5";

beforeEach(() => {
  adminFetch.mockReset();
  window.scrollTo = vi.fn(); // a pop-up holds the page still; jsdom has no scrolling
  vi.useFakeTimers({ toFake: ["Date"] }); // a date from another year prints its year
  vi.setSystemTime(new Date("2026-10-01T16:00:00.000Z"));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("shows the newest five, and Load brings the next five after the last one shown", async () => {
  adminFetch.mockImplementation((path) => Promise.resolve(path === TOP ? page([20, 19, 18, 17, 16], true) : page([15, 14], false)));
  render(<PriceMatchHistory again={0} />);
  expect(await screen.findByRole("heading", { name: "Earlier emails" })).toBeInTheDocument();
  expect(lines()).toEqual(["Email 20", "Email 19", "Email 18", "Email 17", "Email 16"]);

  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  await waitFor(() => expect(lines()).toHaveLength(7));
  expect(lines().slice(5)).toEqual(["Email 15", "Email 14"]);
  expect(paths()).toEqual([TOP, "/admin/price-match/drafts?status=history&limit=5&before=16"]);
  expect(screen.queryByRole("button", { name: "Load" })).toBeNull(); // nothing older is left
});

it("leaves the section out when there is no earlier email", async () => {
  adminFetch.mockResolvedValue(page([], false));
  const { container } = render(<PriceMatchHistory again={0} />);
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
  await act(async () => {});
  expect(container).toBeEmptyDOMElement();
});

it("says a failed read once with Retry, and never as an empty list", async () => {
  let fail = true;
  adminFetch.mockImplementation(() => (fail ? Promise.reject(new Error("Synthetic read failure")) : Promise.resolve(page([20], false))));
  render(<PriceMatchHistory again={0} />);
  expect(await screen.findByText("Earlier emails did not load.")).toBeInTheDocument();
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(lines()).toEqual(["Email 20"]));
  expect(screen.queryByText("Earlier emails did not load.")).toBeNull();
});

it("keeps the lines when a next page fails, and Retry asks for that same page", async () => {
  let fail = true;
  adminFetch.mockImplementation((path) => {
    if (path === TOP) return Promise.resolve(page([20, 19, 18, 17, 16], true));
    return fail ? Promise.reject(new Error("Synthetic read failure")) : Promise.resolve(page([15], false));
  });
  render(<PriceMatchHistory again={0} />);
  fireEvent.click(await screen.findByRole("button", { name: "Load" }));
  expect(await screen.findByText("Earlier emails did not load.")).toBeInTheDocument();
  expect(lines()).toHaveLength(5);
  expect(screen.queryByRole("button", { name: "Load" })).toBeNull(); // one way on, not two

  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(lines()).toHaveLength(6));
  expect(paths().slice(1)).toEqual(Array(2).fill("/admin/price-match/drafts?status=history&limit=5&before=16"));
});

it("reads again from the top, as long as it is, each time the waiting list is read again", async () => {
  let top = page([20, 19, 18, 17, 16], true);
  adminFetch.mockImplementation((path) => Promise.resolve(path.includes("before=") ? page([15, 14, 13, 12, 11], true) : top));
  const { rerender } = render(<PriceMatchHistory again={0} />);
  fireEvent.click(await screen.findByRole("button", { name: "Load" }));
  await waitFor(() => expect(lines()).toHaveLength(10));

  top = page([21, 20, 19, 18, 17, 16, 15, 14, 13, 12], true);
  rerender(<PriceMatchHistory again={1} />);
  await waitFor(() => expect(lines()[0]).toBe("Email 21"));
  expect(lines()).toHaveLength(10); // the list did not fold back to five under the reader
  expect(paths()[paths().length - 1]).toBe("/admin/price-match/drafts?status=history&limit=10");
});

it("reads a list longer than one server read again whole, 50 at a time", async () => {
  // The route's own bounds: newest first, never more than 50 a read.
  let ids = Array.from({ length: 60 }, (_, at) => 60 - at);
  adminFetch.mockImplementation((path) => {
    const query = new URLSearchParams(path.split("?")[1]);
    const older = ids.filter((id) => !query.get("before") || id < Number(query.get("before")));
    const limit = Math.min(50, Number(query.get("limit")));
    return Promise.resolve(page(older.slice(0, limit), older.length > limit));
  });
  const { rerender } = render(<PriceMatchHistory again={0} />);
  await screen.findByRole("button", { name: "Load" });
  for (let shown = 10; shown <= 55; shown += 5) {
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() => expect(lines()).toHaveLength(shown));
  }

  ids = [61, ...ids];
  adminFetch.mockClear();
  rerender(<PriceMatchHistory again={1} />);
  await waitFor(() => expect(lines()[0]).toBe("Email 61"));
  expect(lines()).toHaveLength(55); // nothing the reader had loaded fell off the end
  expect(lines()[54]).toBe("Email 7");
  expect(paths()).toEqual([
    "/admin/price-match/drafts?status=history&limit=55",
    "/admin/price-match/drafts?status=history&limit=5&before=12",
  ]);
});

it("never drops a page that is on its way for a read from the top: that read waits, then reads the longer list", async () => {
  let finishPage;
  adminFetch.mockImplementation((path) => {
    if (path.includes("before=")) return new Promise((resolve) => { finishPage = resolve; });
    return Promise.resolve(page(path === TOP ? [20, 19, 18, 17, 16] : [21, 20, 19, 18, 17, 16, 15], true));
  });
  const { rerender } = render(<PriceMatchHistory again={0} />);
  fireEvent.click(await screen.findByRole("button", { name: "Load" }));
  await waitFor(() => expect(finishPage).toBeTypeOf("function"));
  rerender(<PriceMatchHistory again={1} />);
  expect(paths()).toHaveLength(2); // no second read runs beside the page
  await act(async () => { finishPage(page([15, 14], false)); });
  await waitFor(() => expect(lines()[0]).toBe("Email 21")); // the read that waited
  expect(lines()).toHaveLength(7); // the tap was not lost, and the list did not fold back to five
  expect(paths()[2]).toBe("/admin/price-match/drafts?status=history&limit=7");
});

it("holds a tap on Load behind a read that follows the waiting list: the page starts after the last line as it is then", async () => {
  const finish = {};
  adminFetch.mockImplementation((path) => {
    if (path === TOP && !finish.opened) { finish.opened = true; return Promise.resolve(page([20, 19, 18, 17, 16], true)); }
    return new Promise((resolve) => { finish[path.includes("before=") ? "page" : "top"] = resolve; });
  });
  const { rerender } = render(<PriceMatchHistory again={0} />);
  await screen.findByRole("button", { name: "Load" });
  rerender(<PriceMatchHistory again={1} />);
  await waitFor(() => expect(finish.top).toBeTypeOf("function"));
  expect(screen.getByRole("button", { name: "Load" })).toBeEnabled(); // the button does not blink with each quiet read

  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  expect(screen.getByRole("button", { name: "Load" })).toBeDisabled(); // the tap is held, not lost
  expect(paths()).toHaveLength(2); // and no second read runs beside the first
  await act(async () => { finish.top(page([21, 20, 19, 18, 17], true)); });
  await waitFor(() => expect(finish.page).toBeTypeOf("function"));
  expect(paths()[2]).toBe("/admin/price-match/drafts?status=history&limit=5&before=17");
  await act(async () => { finish.page(page([16, 15], false)); });
  expect(lines()).toEqual(["Email 21", "Email 20", "Email 19", "Email 18", "Email 17", "Email 16", "Email 15"]); // none twice, none skipped
});

it("runs a Retry tapped during a read that fails the same way again: the tap is not left waiting", async () => {
  const fail = [];
  let reads = 0;
  adminFetch.mockImplementation(() => {
    reads += 1;
    if (reads === 1) return Promise.resolve(page([20, 19], false));
    if (reads === 4) return Promise.resolve(page([21, 20, 19], false));
    return new Promise((_, reject) => { fail.push(reject); });
  });
  const { rerender } = render(<PriceMatchHistory again={0} />);
  await waitFor(() => expect(lines()).toHaveLength(2));
  rerender(<PriceMatchHistory again={1} />);
  await waitFor(() => expect(fail).toHaveLength(1));
  await act(async () => { fail[0](new Error("Synthetic read failure")); });
  expect(await screen.findByText("Earlier emails did not load.")).toBeInTheDocument();

  rerender(<PriceMatchHistory again={2} />);
  await waitFor(() => expect(fail).toHaveLength(2));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await act(async () => { fail[1](new Error("Synthetic read failure")); }); // the same failure: nothing on the screen changes
  await waitFor(() => expect(lines()[0]).toBe("Email 21"));
  expect(screen.queryByText("Earlier emails did not load.")).toBeNull();
});

// A read from the top that failed stays failed until a read from the top succeeds, whatever a page does after it.
it.each([
  ["reads fine", false],
  ["fails too", true],
])("keeps a failed read from the top on the screen when a page tapped during it %s: Retry reads from the top first", async (_, pageFails) => {
  let failTop;
  let tops = 0;
  let pages = 0;
  adminFetch.mockImplementation((path) => {
    const query = new URLSearchParams(path.split("?")[1]);
    if (query.get("before")) {
      pages += 1;
      if (pageFails && pages === 1) return Promise.reject(new Error("Synthetic read failure"));
      return Promise.resolve(page([query.get("before") - 1, query.get("before") - 2], false));
    }
    tops += 1;
    if (tops === 2) return new Promise((_, reject) => { failTop = reject; });
    return Promise.resolve(page(tops === 1 ? [20, 19, 18, 17, 16] : [21, 20, 19, 18, 17, 16, 15].slice(0, query.get("limit")), true));
  });
  const { rerender } = render(<PriceMatchHistory again={0} />);
  await screen.findByRole("button", { name: "Load" });
  rerender(<PriceMatchHistory again={1} />);
  await waitFor(() => expect(failTop).toBeTypeOf("function"));
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  await act(async () => { failTop(new Error("Synthetic read failure")); });
  await waitFor(() => expect(pages).toBe(1)); // the page held behind it
  await act(async () => {});
  expect(lines()).toHaveLength(pageFails ? 5 : 7);
  expect(screen.getByText("Earlier emails did not load.")).toBeInTheDocument(); // the top is still not read

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(lines()[0]).toBe("Email 21"));
  expect(tops).toBe(3);
  if (pageFails) {
    expect(screen.getByText("Earlier emails did not load.")).toBeInTheDocument(); // now the page is what is left
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(lines()).toHaveLength(7));
    expect(paths()[paths().length - 1]).toBe("/admin/price-match/drafts?status=history&limit=5&before=17");
  }
  expect(screen.queryByText("Earlier emails did not load.")).toBeNull();
});

// And the other way round: a page that failed stays failed until it reads, or until nothing older is left to read.
it.each([
  ["stays on the screen when a read from the top then reads fine, and Retry reads that page", true],
  ["is dropped when the read from the top finds no older email left", false],
])("a failed page %s", async (_, olderLeft) => {
  let failPage;
  adminFetch.mockImplementation((path) => {
    if (path.includes("before=") && !failPage) return new Promise((_, reject) => { failPage = reject; });
    if (path.includes("before=")) return Promise.resolve(page([15, 14], false));
    return Promise.resolve(page([20, 19, 18, 17, 16], path === TOP && paths().length > 1 ? olderLeft : true));
  });
  const { rerender } = render(<PriceMatchHistory again={0} />);
  fireEvent.click(await screen.findByRole("button", { name: "Load" }));
  await waitFor(() => expect(failPage).toBeTypeOf("function"));
  rerender(<PriceMatchHistory again={1} />); // held behind the page
  await act(async () => { failPage(new Error("Synthetic read failure")); });
  await waitFor(() => expect(paths()).toHaveLength(3)); // the read from the top that waited
  await act(async () => {});
  expect(lines()).toHaveLength(5);

  if (!olderLeft) {
    expect(screen.queryByText("Earlier emails did not load.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Load" })).toBeNull();
    return;
  }
  expect(screen.getByText("Earlier emails did not load.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(lines()).toHaveLength(7));
  expect(paths()[3]).toBe("/admin/price-match/drafts?status=history&limit=5&before=16");
  expect(screen.queryByText("Earlier emails did not load.")).toBeNull();
});

it("opens a line in a pop-up to read: no button there sends or dismisses, and the X closes it", async () => {
  const sent = earlier(20, { sent_by: "Dana" });
  adminFetch.mockImplementation((path) => Promise.resolve(path === TOP ? { drafts: [sent], more: false } : { draft: { ...full(sent), message_id: "msg-20" } }));
  render(<PriceMatchHistory again={0} />);
  fireEvent.click(await screen.findByRole("button", { name: /Email 20/ }));
  const popup = await screen.findByRole("dialog", { name: "Earlier email" });
  expect(await within(popup).findByRole("heading", { name: "Email 20" })).toBeInTheDocument();
  expect(within(popup).getByText("To rep@example.test · sent Sep 25, 6:02 AM by Dana")).toBeInTheDocument();
  expect(within(popup).getByText("SendGrid ID msg-20")).toBeInTheDocument();
  expect(within(popup).getByTitle("Price-match email preview")).toHaveAttribute("sandbox", "");
  expect(within(popup).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Close"]);
  expect(paths()).toEqual([TOP, "/admin/price-match/drafts/20"]);

  fireEvent.click(within(popup).getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("names each state in plain words: who dismissed a draft and when, and that one went out of date", async () => {
  const dismissed = earlier(20, { status: "dismissed", sent_at: null, dismissed_at: "2026-09-26T15:00:00.000Z" });
  const outdated = earlier(19, { status: "superseded", sent_at: null });
  const drafts = { 20: { ...full(dismissed), sent_by: "Dana" }, 19: full(outdated) };
  adminFetch.mockImplementation((path) => Promise.resolve(path === TOP ? { drafts: [dismissed, outdated], more: false } : { draft: drafts[path.split("/").pop()] }));
  render(<PriceMatchHistory again={0} />);
  const line = await screen.findByRole("button", { name: /Email 20/ });
  expect(line).toHaveTextContent(/^Email 20Dismissed Sep 26, 11:00 AM$/); // its subject, then where it stands, once
  expect(screen.getByRole("button", { name: /Email 19/ })).toHaveTextContent(/^Email 19Out of date, created Sep 24, 8:00 AM$/);

  fireEvent.click(line);
  const popup = await screen.findByRole("dialog");
  expect(await within(popup).findByText(/dismissed Sep 26, 11:00 AM by Dana/)).toBeInTheDocument();
  expect(within(popup).queryByText(/created Sep 24.* by Dana/)).toBeNull();
  expect(within(popup).getByText("Not sent.")).toBeInTheDocument(); // the line above it says it was dismissed
  fireEvent.click(within(popup).getByRole("button", { name: "Close" }));

  // A scan takes a waiting draft off with or without a new one in its place, so it is never called replaced.
  fireEvent.click(screen.getByRole("button", { name: /Email 19/ }));
  expect(await within(await screen.findByRole("dialog")).findByText("Out of date, not sent.")).toBeInTheDocument();
  for (const stored of ["pending", "dismissed", "superseded"]) expect(screen.queryByText(stored)).toBeNull();
});

it("never calls a draft unsent when a send was tried before it was dismissed", async () => {
  const tried = earlier(20, { status: "dismissed", sent_at: null, dismissed_at: "2026-09-26T15:00:00.000Z" });
  adminFetch.mockImplementation((path) => Promise.resolve(
    path === TOP ? { drafts: [tried], more: false } : { draft: { ...full(tried), send_attempted_at: "2026-09-26T14:00:00.000Z" } },
  ));
  render(<PriceMatchHistory again={0} />);
  fireEvent.click(await screen.findByRole("button", { name: /Email 20/ }));
  expect(await screen.findByText("Dismissed after a send was tried. It may have reached rep@example.test.")).toBeInTheDocument();
  expect(screen.queryByText(/not sent/i)).toBeNull();
});

it("prints the year on an email from another year", async () => {
  const old = earlier(3, { sent_at: "2025-12-08T09:00:00.000Z" });
  adminFetch.mockResolvedValue({ drafts: [old, earlier(2)], more: false });
  render(<PriceMatchHistory again={0} />);
  expect(await screen.findByRole("button", { name: /Email 3/ })).toHaveTextContent("Sent Dec 8, 2025, 4:00 AM");
  expect(screen.getByRole("button", { name: /Email 2/ })).toHaveTextContent("Sent Sep 25, 6:02 AM");
});

it("says when an email did not open, and reads it again on Retry", async () => {
  let fail = true;
  adminFetch.mockImplementation((path) => {
    if (path === TOP) return Promise.resolve(page([20], false));
    return fail ? Promise.reject(new Error("Synthetic read failure")) : Promise.resolve({ draft: full(earlier(20)) });
  });
  render(<PriceMatchHistory again={0} />);
  fireEvent.click(await screen.findByRole("button", { name: /Email 20/ }));
  const popup = await screen.findByRole("dialog");
  expect(await within(popup).findByText("Couldn't load this email.")).toBeInTheDocument();
  fail = false;
  fireEvent.click(within(popup).getByRole("button", { name: "Retry" }));
  expect(await within(popup).findByRole("heading", { name: "Email 20" })).toBeInTheDocument();
  expect(within(popup).queryByText("Couldn't load this email.")).toBeNull();
});

it("opens nothing when an email arrives after its pop-up was closed, and never shows one email under another's line", async () => {
  const finish = {};
  adminFetch.mockImplementation((path) => {
    if (path === TOP) return Promise.resolve(page([20, 19], false));
    return new Promise((resolve) => { finish[path.split("/").pop()] = resolve; });
  });
  render(<PriceMatchHistory again={0} />);
  fireEvent.click(await screen.findByRole("button", { name: /Email 20/ }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Close" }));
  await act(async () => { finish[20]({ draft: full(earlier(20)) }); });
  expect(screen.queryByRole("dialog")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: /Email 20/ }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
  fireEvent.click(screen.getByRole("button", { name: /Email 19/ }));
  await act(async () => { finish[20]({ draft: full(earlier(20)) }); });
  expect(within(screen.getByRole("dialog")).queryByRole("heading", { name: "Email 20" })).toBeNull();
  await act(async () => { finish[19]({ draft: full(earlier(19)) }); });
  expect(within(screen.getByRole("dialog")).getByRole("heading", { name: "Email 19" })).toBeInTheDocument();
});
