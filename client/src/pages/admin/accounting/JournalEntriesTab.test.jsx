// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import JournalEntriesTab from "./JournalEntriesTab";

const ACCOUNTS = [
  { id: "acct-checking", code: "1010", name: "Operating Checking", account_type: "asset" },
  { id: "acct-card", code: "2000", name: "Business Credit Cards", account_type: "liability" },
  { id: "acct-software", code: "6350", name: "Software", account_type: "expense" },
];
const POSTED = {
  id: "entry-7", entry_number: 7, entry_date: "2026-11-03", memo: "Posted sample", entry_type: "adjusting", total_cents: 5000,
  lines: [{ id: "line-1", account_code: "6350", account_name: "Software", debit_cents: 5000, credit_cents: 0 }],
};

const answer = (body, status = 200) => Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });
const refusal = (code, error = "Refused") => answer({ error, code }, 409);

// Lists answer from `entries`; each write takes the next answer queued for it, in order.
function serveLedger({ entries = [], writes = [] } = {}) {
  const sent = [];
  global.fetch = vi.fn((url, options = {}) => {
    const path = String(url).split("/admin/accounting")[1];
    if (!options.method) {
      return answer(path.startsWith("/accounts") ? { accounts: ACCOUNTS } : { entries, total: entries.length });
    }
    sent.push({ path, body: JSON.parse(options.body) });
    return writes.shift()();
  });
  return sent;
}

async function fillEntry(memo = "Sample adjustment") {
  fireEvent.click(await screen.findByRole("button", { name: "New entry" }));
  const popup = await screen.findByRole("dialog");
  await within(popup).findAllByRole("option", { name: /6350/ });
  fireEvent.change(within(popup).getByLabelText("Memo"), { target: { value: memo } });
  fireEvent.change(within(popup).getByLabelText("Account line 1"), { target: { value: "acct-software" } });
  fireEvent.change(within(popup).getByLabelText("Debit line 1"), { target: { value: "50.00" } });
  fireEvent.change(within(popup).getByLabelText("Account line 2"), { target: { value: "acct-checking" } });
  fireEvent.change(within(popup).getByLabelText("Credit line 2"), { target: { value: "50.00" } });
  return popup;
}

const post = (popup, name = "Post entry") => fireEvent.click(within(popup).getByRole("button", { name }));

describe("JournalEntriesTab", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    localStorage.setItem("waves_admin_token", "test-token");
  });

  afterEach(() => {
    cleanup();
    global.fetch = originalFetch;
  });

  it("asks for a reason when the month is closed, then posts the same submission with it", async () => {
    const sent = serveLedger({
      writes: [() => refusal("PERIOD_SOFT_CLOSED"), () => answer({ created: true, entry: POSTED }, 201)],
    });
    render(<JournalEntriesTab />);
    const popup = await fillEntry();

    post(popup);
    expect(await within(popup).findByRole("alert")).toHaveTextContent("This date is in a soft-closed month. Give a reason to post anyway, or change the date.");
    expect(sent[0].body.allowSoftClosed).toBeUndefined();

    fireEvent.change(within(popup).getByLabelText("Reason for posting into a closed period"), { target: { value: "Late bank fee" } });
    post(popup);

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(sent[1].body).toMatchObject({ allowSoftClosed: true, softClosedReason: "Late bank fee", memo: "Sample adjustment" });
    expect(sent[1].body.idempotencyKey).toBe(sent[0].body.idempotencyKey);
  });

  it("drops the reason step when the date changes", async () => {
    serveLedger({ writes: [() => refusal("PERIOD_RECONCILED")] });
    render(<JournalEntriesTab />);
    const popup = await fillEntry();

    post(popup);
    expect(await within(popup).findByRole("alert")).toHaveTextContent("on or before a finished reconciliation");
    fireEvent.change(within(popup).getByLabelText("Entry Date (ET)"), { target: { value: "2026-12-01" } });

    expect(within(popup).queryByLabelText("Reason for posting into a closed period")).not.toBeInTheDocument();
    expect(within(popup).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("gives a transfer into a closed month a way out, but no override", async () => {
    const sent = serveLedger({ writes: [() => refusal("PERIOD_SOFT_CLOSED"), () => refusal("PERIOD_SOFT_CLOSED")] });
    render(<JournalEntriesTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Record transfer" }));
    const popup = await screen.findByRole("dialog");
    await within(popup).findAllByRole("option", { name: /1010/ });
    fireEvent.change(within(popup).getByLabelText("Amount ($)"), { target: { value: "25" } });
    fireEvent.change(within(popup).getByLabelText("From Account (Credit)"), { target: { value: "acct-checking" } });
    fireEvent.change(within(popup).getByLabelText("To Account / Card Paid (Debit)"), { target: { value: "acct-card" } });

    post(popup, "Post transfer");
    expect(await within(popup).findByRole("alert")).toHaveTextContent("Change the date, or post it as a journal entry with a reason.");
    expect(within(popup).queryByLabelText("Reason for posting into a closed period")).not.toBeInTheDocument();

    post(popup, "Post transfer");
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].body).toEqual(sent[0].body);
    expect(sent[1].body.allowSoftClosed).toBeUndefined();
  });

  it("keeps its key when the server does not answer, and says when the entry was already posted", async () => {
    const sent = serveLedger({
      writes: [() => Promise.reject(new TypeError("Failed to fetch")), () => answer({ created: false, entry: POSTED })],
    });
    render(<JournalEntriesTab />);
    const popup = await fillEntry();

    post(popup);
    expect(await within(popup).findByRole("alert")).toHaveTextContent("No answer from the server. Post again: this form cannot post the same thing twice.");
    post(popup);

    expect(await screen.findByText("Entry #7 was already posted from this form. Nothing new was added.")).toBeInTheDocument();
    expect(sent[1].body.idempotencyKey).toBe(sent[0].body.idempotencyKey);
  });

  it("keeps the draft and its key when the popup is closed and opened again", async () => {
    const sent = serveLedger({
      writes: [() => Promise.reject(new TypeError("Failed to fetch")), () => answer({ created: false, entry: POSTED })],
    });
    render(<JournalEntriesTab />);
    const popup = await fillEntry("Kept draft");
    post(popup);
    await within(popup).findByRole("alert");

    fireEvent.click(within(popup).getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "New entry" }));
    const reopened = await screen.findByRole("dialog");
    expect(within(reopened).getByLabelText("Memo")).toHaveValue("Kept draft");
    post(reopened);

    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].body.idempotencyKey).toBe(sent[0].body.idempotencyKey);
  });

  it("after a conflict, starts a blank entry with a new key", async () => {
    const sent = serveLedger({
      writes: [() => refusal("IDEMPOTENCY_CONFLICT"), () => answer({ created: true, entry: POSTED }, 201)],
    });
    render(<JournalEntriesTab />);
    const popup = await fillEntry();

    post(popup);
    expect(await within(popup).findByRole("alert")).toHaveTextContent("This form already posted once");
    fireEvent.click(within(popup).getByRole("button", { name: "Start a new entry" }));
    expect(within(popup).getByLabelText("Memo")).toHaveValue("");
    expect(within(popup).queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(within(popup).getByRole("button", { name: "Cancel" }));
    post(await fillEntry("Second try"));

    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].body.idempotencyKey).not.toBe(sent[0].body.idempotencyKey);
  });

  it("reverses into a closed month only on a second post, for the reason already given", async () => {
    const sent = serveLedger({
      entries: [POSTED],
      writes: [() => refusal("PERIOD_SOFT_CLOSED"), () => answer({ originalId: POSTED.id, reversal: { id: "entry-8" } }, 201)],
    });
    render(<JournalEntriesTab />);
    fireEvent.click(await screen.findByRole("button", { name: /Posted sample/ }));
    fireEvent.click(screen.getByRole("button", { name: "Reverse entry" }));
    const popup = await screen.findByRole("dialog");
    fireEvent.change(within(popup).getByLabelText("Reason"), { target: { value: "Posted to the wrong account" } });

    post(popup, "Post reversal");
    expect(await within(popup).findByRole("alert")).toHaveTextContent("Post again to reverse on this date for the reason given, or change the date.");
    post(popup, "Post reversal");

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(sent[0]).toMatchObject({ path: "/journal-entries/entry-7/reverse", body: { reason: "Posted to the wrong account" } });
    expect(sent[0].body.allowSoftClosed).toBeUndefined();
    expect(sent[1].body).toMatchObject({ allowSoftClosed: true, reason: "Posted to the wrong account" });
  });

  it("opens the reversal popup blank for the next entry", async () => {
    serveLedger({ entries: [POSTED, { ...POSTED, id: "entry-9", entry_number: 9 }] });
    render(<JournalEntriesTab />);
    for (const row of await screen.findAllByRole("button", { name: /Posted sample/ })) fireEvent.click(row);
    const [first, second] = screen.getAllByRole("button", { name: "Reverse entry" });
    fireEvent.click(first);
    let popup = await screen.findByRole("dialog");
    fireEvent.change(within(popup).getByLabelText("Reason"), { target: { value: "Meant for entry 7" } });
    fireEvent.click(within(popup).getByRole("button", { name: "Cancel" }));

    fireEvent.click(second);
    popup = await screen.findByRole("dialog");
    expect(within(popup).getByLabelText("Reason")).toHaveValue("");
  });

  it("does not close or post again while a post is in flight", async () => {
    let finish;
    const sent = serveLedger({ writes: [() => new Promise((resolve) => { finish = resolve; })] });
    render(<JournalEntriesTab />);
    const popup = await fillEntry();

    post(popup);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(within(popup).getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.keyDown(popup, { key: "Escape" });
    fireEvent.submit(popup.querySelector("form"));

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(sent).toHaveLength(1);
    finish({ ok: true, status: 201, json: () => Promise.resolve({ created: true, entry: POSTED }) });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("names a line whose amount is not above zero and holds the post", async () => {
    serveLedger();
    render(<JournalEntriesTab />);
    const popup = await fillEntry();

    fireEvent.change(within(popup).getByLabelText("Debit line 1"), { target: { value: "-50" } });

    expect(within(popup).getByText("Line 1: enter the amount as a number above zero.")).toBeInTheDocument();
    expect(within(popup).getByRole("button", { name: "Post entry" })).toBeDisabled();
  });

  it("sends one search per pause and ignores a slower answer to an older question", async () => {
    let finishFirstLoad;
    const searches = [];
    global.fetch = vi.fn((url) => {
      const path = String(url).split("/admin/accounting")[1];
      if (path.startsWith("/accounts")) return answer({ accounts: ACCOUNTS });
      const term = new URLSearchParams(path.split("?")[1]).get("search");
      searches.push(term);
      if (term === null) return new Promise((resolve) => { finishFirstLoad = resolve; });
      return answer({ entries: [{ ...POSTED, memo: "Zebra match" }], total: 1 });
    });
    render(<JournalEntriesTab />);
    const box = screen.getByRole("searchbox", { name: "Search journal entries" });

    fireEvent.change(box, { target: { value: "z" } });
    fireEvent.change(box, { target: { value: "zebra" } });
    expect(await screen.findByText("Zebra match")).toBeInTheDocument();
    finishFirstLoad({ ok: true, status: 200, json: () => Promise.resolve({ entries: [{ ...POSTED, memo: "Stale row" }], total: 1 }) });

    await waitFor(() => expect(searches).toEqual([null, "zebra"]));
    expect(screen.queryByText("Stale row")).not.toBeInTheDocument();
    expect(screen.getByText("Zebra match")).toBeInTheDocument();
  });

  it("says no entries match when a search finds nothing, and shows why a row matched", async () => {
    const withContext = { ...POSTED, reference: "INV-204", lines: [{ ...POSTED.lines[0], vendor_name: "Sample Fumigation Co" }] };
    serveLedger({ entries: [withContext] });
    const { unmount } = render(<JournalEntriesTab />);
    expect(await screen.findByText(/Ref INV-204/)).toBeInTheDocument();
    expect(screen.getByText(/Sample Fumigation Co/)).toBeInTheDocument();
    unmount();

    serveLedger();
    render(<JournalEntriesTab />);
    expect(await screen.findByText("No journal entries posted yet.")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search journal entries" }), { target: { value: "nothing" } });
    expect(await screen.findByText("No entries match.")).toBeInTheDocument();
  });

  it("groups entries by day and keeps debits and credits closed until opened", async () => {
    serveLedger({ entries: [
      { ...POSTED, id: "entry-9", entry_number: 9, entry_date: "2026-11-04", entry_type: "operational", source_type: "stripe_payout", memo: "Payout" },
      { ...POSTED, id: "entry-8", entry_number: 8, entry_date: "2026-11-04", memo: "Undone", reversed_by_entry_id: "entry-9" },
      POSTED,
    ] });
    render(<JournalEntriesTab />);
    const day = (await screen.findByRole("heading", { name: "Wednesday, November 4, 2026" })).closest("section");
    expect(within(day).getAllByRole("button")).toHaveLength(2);
    expect(within(day).getByRole("button", { name: /Payout/ })).toHaveTextContent("#9, Stripe payout");
    expect(screen.getByRole("button", { name: /Posted sample/ })).toHaveTextContent("#7, Adjusting");
    expect(screen.queryByRole("table")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Undone/ }));
    expect(screen.getByRole("cell", { name: /Software 6350/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Reverse entry" })).toBeNull();
  });

  it("opens a search result only when the match is inside the entry", async () => {
    serveLedger({ entries: [POSTED] });
    render(<JournalEntriesTab />);
    const row = () => screen.getByRole("button", { name: /Posted sample/ });
    const box = await screen.findByRole("searchbox", { name: "Search journal entries" });
    fireEvent.change(box, { target: { value: "software" } });
    await waitFor(() => expect(row()).toHaveAttribute("aria-expanded", "true"));
    fireEvent.change(box, { target: { value: "posted" } });
    await waitFor(() => expect(row()).toHaveAttribute("aria-expanded", "false"));
  });

  it("keeps each vendor beside its own line", async () => {
    const line = (id, account_name, vendor_name) => ({ id, account_code: "6350", account_name, vendor_name, debit_cents: 2500, credit_cents: 0 });
    serveLedger({ entries: [{ ...POSTED, lines: [line("a", "Software", "Vendor One"), line("b", "Rent", "Vendor Two"), line("c", "Utilities", null)] }] });
    render(<JournalEntriesTab />);
    fireEvent.click(await screen.findByRole("button", { name: /Posted sample/ }));
    expect(screen.getByRole("cell", { name: /Software/ })).toHaveTextContent("Vendor One");
    expect(screen.getByRole("cell", { name: /Rent/ })).toHaveTextContent("Vendor Two");
    expect(screen.getByRole("cell", { name: /Utilities/ })).toHaveTextContent(/^Utilities 6350$/);
  });
});
