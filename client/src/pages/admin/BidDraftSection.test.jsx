// @vitest-environment jsdom
// An open bid's draft: what Draft sends, what each tab shows, and what is saved. Synthetic data only.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));

vi.mock("../../components/PdfViewer", () => ({ default: ({ title, pdf, onClose }) => <div role="dialog" aria-label={title}>{pdf.filename}<button type="button" onClick={onClose}>x</button></div> }));

import BidDraftSection from "./BidDraftSection";

const FILES = [{ id: "a1", name: "rfq.pdf" }];
const ready = (over = {}) => ({
  status: "ready", files: FILES, read_id: "r1", documents: [{ name: "rfq.pdf", attachment_ids: ["a1"] }], error: null,
  missing: [
    { id: "price:visit", name: "Price per visit", fact: "12 visits a year", step: "price", document: 1, page: 9 },
    { id: "document:ins", name: "Insurance", fact: "They ask for $2. Ours says $1.", alert: true, step: "kit", kit_item: "row-1", document: 1, page: 6 },
  ],
  answers: [{ id: "fact:legal_name", name: "Legal name", value: "Sample LLC", source: "kit", document: 1, page: 8 }],
  rules: [{ label: "Site visit", value: "Jan 8", required: true, document: 1, page: 3 }],
  packet: { id: "p1", file_name: "Bid - Parks.pdf", by_hand: [], approved: false }, ...over,
});
const reply = (body, ok = true) => Promise.resolve({ ok, json: async () => body });
const show = (initial, onDirtyChange = vi.fn(), props = {}) => { render(<MemoryRouter><BidDraftSection bidId="b1" bidStatus="new" initial={initial} onDirtyChange={onDirtyChange} {...props} /></MemoryRouter>); return onDirtyChange; };
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const saved = () => JSON.parse(JSON.stringify(adminFetch.mock.calls.at(-1)[1].body));

beforeEach(() => { adminFetch.mockReset(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("reads only the files left on the list, and shows the draft when the read is done", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const onRead = vi.fn();
  show({ status: "none", files: [...FILES, { id: "a2", name: "flyer.pdf" }] }, undefined, { onRead });
  fireEvent.click(screen.getByRole("button", { name: "Remove flyer.pdf" }));
  const added = new File(["%PDF-"], "scope.pdf", { type: "application/pdf" });
  fireEvent.change(screen.getByLabelText("Bid files"), { target: { files: [added] } });
  adminFetch.mockImplementation((_path, { method } = {}) => reply(method === "POST" ? { ok: true } : { draft: ready() }));
  fireEvent.click(screen.getByRole("button", { name: "Draft" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Reading");
  const { body } = adminFetch.mock.calls[0][1];
  expect(body.getAll("attachment_ids")).toEqual(["a1"]);
  expect(body.getAll("files").map((file) => file.name)).toEqual(["scope.pdf"]);
  expect(onRead).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(4100);
  expect(await screen.findByRole("tab", { name: "Missing 2" })).toBeInTheDocument();
  expect(onRead).toHaveBeenCalledTimes(1); // the page loads the quote the read started
  expect(screen.queryByRole("button", { name: "Draft" })).not.toBeInTheDocument();
});

it("keeps an added file on the list when its read fails, and drops it when one succeeds", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  show({ status: "none", files: FILES });
  fireEvent.change(screen.getByLabelText("Bid files"), { target: { files: [new File(["%PDF-"], "scope.pdf", { type: "application/pdf" })] } });
  let next = { status: "failed", files: FILES, error: "The files could not be read. Try again." };
  adminFetch.mockImplementation((_path, { method } = {}) => reply(method === "POST" ? { ok: true } : { draft: next }));
  const names = () => adminFetch.mock.calls.filter(([, o]) => o?.method === "POST").at(-1)[1].body.getAll("files").map((file) => file.name);
  fireEvent.click(screen.getByRole("button", { name: "Draft" }));
  await screen.findByRole("status");
  await vi.advanceTimersByTimeAsync(4100);
  expect(await screen.findByText("scope.pdf")).toBeInTheDocument();
  next = ready();
  fireEvent.click(screen.getByRole("button", { name: "Draft" }));
  await screen.findByRole("status");
  expect(names()).toEqual(["scope.pdf"]);
  await vi.advanceTimersByTimeAsync(4100);
  expect(await screen.findByRole("tab", { name: "Missing 2" })).toBeInTheDocument();
  expect(screen.queryByText("scope.pdf")).not.toBeInTheDocument();
});

it("keeps naming a file it could not open after the read, until that file is added as a PDF", () => {
  const warning = "Draft cannot open Old Specs.doc. Add it as a PDF.";
  show(ready({ unreadable: ["Old Specs.doc"] }));
  expect(screen.queryByRole("button", { name: "Draft" })).toBeNull();
  expect(screen.getByText(warning)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Bid files"), { target: { files: [new File(["%PDF-"], "old specs.pdf")] } });
  expect(screen.queryByText(warning)).toBeNull();
  cleanup();
  show(ready({ unreadable: ["Old Specs.doc"], documents: [{ name: "rfq.pdf", attachment_ids: ["a1"] }, { name: "Old specs.pdf", attachment_ids: [] }] }));
  expect(screen.queryByText(warning)).toBeNull();
});

it("lists the email with the files, names what it cannot open, and cites a Word file by name", () => {
  show({ status: "none", files: [{ id: "e1", name: "Email, Dec 21.txt" }, { id: "w1", name: "PWS.docx" }], unreadable: ["plans.zip"] });
  expect(screen.getByRole("button", { name: "Remove Email, Dec 21" })).toBeInTheDocument();
  expect(screen.getByText("Draft cannot open plans.zip. Add it as a PDF.")).toBeInTheDocument();
  cleanup();
  show({ status: "none", files: [], unreadable: ["plans.zip", "old.doc"] });
  expect(screen.getByText("Draft cannot open plans.zip, old.doc. Add them as PDFs.")).toBeInTheDocument();
  cleanup();
  show(ready({ documents: [{ name: "PWS.docx", pages: 4, words: true, attachment_ids: ["a1"] }], missing: [{ id: "price:visit", name: "Price per visit", fact: "", step: "price", document: 1, page: null }] }));
  expect(screen.getByText("PWS.docx")).toBeInTheDocument();
});

it("offers Draft again when a new file came in, and warns about a file that was added by hand", () => {
  show(ready({ files: [...FILES, { id: "a9", name: "addendum.pdf" }], documents: [{ name: "rfq.pdf", pages: 14, attachment_ids: ["a1"] }, { name: "scope.pdf", pages: 2, attachment_ids: [] }], rules: [{ label: "Turn in", value: "Online", document: 2, page: 1 }] }));
  expect(screen.getByRole("button", { name: "Draft" })).toBeInTheDocument();
  expect(screen.getByText("Add scope.pdf again, or the new draft leaves it out.")).toBeInTheDocument();
  expect(screen.getByText("p. 9")).toBeInTheDocument();
  tab("Rules");
  expect(screen.getByText("scope p. 1")).toBeInTheDocument();
});

it("opens the kit item that is short, and saves a price only when it is a price", async () => {
  show(ready());
  expect(screen.getByRole("link", { name: "Kit: Insurance" })).toHaveAttribute("href", "/admin/bids?tab=kit&item=row-1");
  fireEvent.click(screen.getByRole("button", { name: "Price: Price per visit" }));
  const dollars = screen.getByLabelText("Dollars");
  fireEvent.change(dollars, { target: { value: "call me" } });
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  fireEvent.change(dollars, { target: { value: "1,480" } });
  adminFetch.mockImplementation(() => reply({ draft: ready({ missing: [] }) }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(saved()).toEqual({ read_id: "r1", item_id: "price:visit", value: "$1,480" });
  expect(screen.getByLabelText("Legal name · p. 8")).toHaveValue("Sample LLC");
});

it("keeps what was typed when the save fails, and says the bid has unsaved work", async () => {
  const onDirtyChange = show(ready());
  tab("Answers");
  const field = screen.getByLabelText("Legal name · p. 8");
  fireEvent.change(field, { target: { value: "Sample Two LLC" } });
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  adminFetch.mockImplementation(() => reply({ error: "This draft changed. Reload and try again." }, false));
  fireEvent.blur(field);
  expect(await screen.findByText(/This draft changed/)).toBeInTheDocument();
  expect(field).toHaveValue("Sample Two LLC");
  fireEvent.change(field, { target: { value: "" } });
  adminFetch.mockClear();
  fireEvent.blur(field);
  expect(field).toHaveValue("Sample LLC");
  expect(adminFetch).not.toHaveBeenCalled();
});

it("keeps an unsaved answer, and its warning, through a tab switch, and Draft waits for it", () => {
  const onDirtyChange = show(ready({ files: [...FILES, { id: "a9", name: "addendum.pdf" }] }));
  tab("Answers");
  fireEvent.change(screen.getByLabelText("Legal name · p. 8"), { target: { value: "Sample Two LLC" } });
  tab("Rules");
  expect(screen.getByRole("button", { name: "Draft" })).toBeDisabled();
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  expect(screen.getByLabelText("Legal name · p. 8")).toHaveValue("Sample Two LLC");
});

it("never replaces newer typing with the reply to an older save, and saves in order", async () => {
  const onDirtyChange = show(ready());
  tab("Answers");
  const field = screen.getByLabelText("Legal name · p. 8");
  const type = (value) => fireEvent.change(field, { target: { value } });
  const answers = [];
  adminFetch.mockImplementation(() => new Promise((resolve) => { answers.push((value) => resolve({ ok: true, json: async () => ({ draft: ready({ answers: [{ ...ready().answers[0], value, source: "typed" }] }) }) })); }));
  type("First LLC");
  fireEvent.blur(field);
  await waitFor(() => expect(answers).toHaveLength(1));
  type("Second LLC");
  fireEvent.blur(field);
  type("Third LLC");
  await Promise.resolve();
  expect(answers).toHaveLength(1);
  answers[0]("First LLC");
  await waitFor(() => expect(answers).toHaveLength(2));
  expect(field).toHaveValue("Third LLC");
  answers[1]("Second LLC");
  tab(/Missing/);
  await waitFor(() => expect(screen.getByRole("button", { name: "Price: Price per visit" })).toBeEnabled());
  expect(field).toHaveValue("Third LLC");
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
});

it("locks a price and its dialog while it saves, and shows a failed save where it was typed", async () => {
  const onDirtyChange = show(ready());
  fireEvent.click(screen.getByRole("button", { name: "Price: Price per visit" }));
  fireEvent.change(screen.getByLabelText("Dollars"), { target: { value: "90" } });
  let fail;
  adminFetch.mockImplementation(() => new Promise((resolve) => { fail = () => resolve({ ok: false, json: async () => ({ error: "Not saved." }) }); }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getByLabelText("Dollars")).toBeDisabled());
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /close/i }));
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  fail();
  expect(await within(screen.getByRole("dialog")).findByText("Not saved.")).toBeInTheDocument();
  expect(screen.getByLabelText("Dollars")).toHaveValue("90");
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /close/i }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
});

it("checks the kit again when the due date moves, and keeps unsaved typing", async () => {
  const page = (dueAt) => <MemoryRouter><BidDraftSection bidId="b1" dueAt={dueAt} initial={first} onDirtyChange={vi.fn()} /></MemoryRouter>;
  const first = ready();
  const { rerender } = render(page("2027-01-22T19:00:00Z"));
  expect(adminFetch).not.toHaveBeenCalled();
  tab("Answers");
  fireEvent.change(screen.getByLabelText("Legal name · p. 8"), { target: { value: "Sample Two LLC" } });
  adminFetch.mockImplementation(() => reply({ draft: ready({ missing: [...first.missing, { id: "document:lic", name: "License", fact: "Expires before the due date", step: "kit", kit_item: "row-2", document: 1, page: 4 }] }) }));
  rerender(page("2027-03-22T19:00:00Z"));
  expect(await screen.findByRole("tab", { name: "Missing 3" })).toBeInTheDocument();
  expect(adminFetch).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText("Legal name · p. 8")).toHaveValue("Sample Two LLC");
});

it("drops a slow look that answers after the read ended", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const looks = [];
  adminFetch.mockImplementation(() => new Promise((resolve) => { looks.push((draft) => resolve({ ok: true, json: async () => ({ draft }) })); }));
  show({ status: "reading", files: FILES });
  await vi.advanceTimersByTimeAsync(8200);
  expect(looks).toHaveLength(2);
  looks[1](ready());
  expect(await screen.findByRole("tab", { name: "Missing 2" })).toBeInTheDocument();
  looks[0]({ status: "reading", files: FILES });
  await vi.advanceTimersByTimeAsync(50);
  expect(screen.getByRole("tab", { name: "Missing 2" })).toBeInTheDocument();
});

it("shows why a read failed and lets it be tried again", () => {
  show({ status: "failed", files: FILES, error: "These files have 300 pages." });
  expect(screen.getByText("These files have 300 pages.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Draft" })).toBeEnabled();
});

const button = (name) => screen.queryByRole("button", { name });
const packet = (over) => ({ id: "p1", file_name: "Bid - Parks.pdf", by_hand: [], approved: false, ...over });
const complete = (over = {}) => ready({ missing: [], ...over });

it("Preview opens the real file, and says why when it cannot be made", async () => {
  show(ready());
  adminFetch.mockReturnValueOnce(reply({ error: "W-9 could not be opened." }, false));
  fireEvent.click(button("Preview"));
  expect(await screen.findByText("W-9 could not be opened.")).toBeInTheDocument();
  adminFetch.mockReturnValueOnce(Promise.resolve({ ok: true, blob: async () => new Blob(["%PDF-"]) }));
  fireEvent.click(button("Preview"));
  expect(await screen.findByRole("dialog", { name: "Packet" })).toHaveTextContent("Bid - Parks.pdf");
  expect(adminFetch.mock.calls.at(-1)[0]).toBe("/admin/bid-desk/b1/draft/packet");
  expect(screen.queryByText("W-9 could not be opened.")).not.toBeInTheDocument();
});

it("Approve waits for what is missing and for typing to be saved", async () => {
  show(ready());
  expect(button("Approve")).toBeDisabled();
  cleanup();
  show(complete());
  expect(button("Approve")).toBeEnabled();
  tab("Answers");
  const field = screen.getByLabelText("Legal name · p. 8");
  fireEvent.change(field, { target: { value: "Other LLC" } });
  expect(button("Approve")).toBeDisabled();
  adminFetch.mockReturnValueOnce(reply({ error: "No." }, false));
  fireEvent.blur(field);
  await screen.findByText("No.");
  expect(button("Approve")).toBeDisabled();
});

it("Prices opens the second file, only when the agency wants prices apart", async () => {
  show(complete({ packet: packet() }));
  expect(screen.queryByRole("button", { name: "Prices" })).toBeNull();
  cleanup();
  show(complete({ packet: packet({ prices_file_name: "Prices - Parks.pdf" }) }));
  adminFetch.mockReturnValueOnce(Promise.resolve({ ok: true, blob: async () => new Blob(["%PDF-"]) }));
  fireEvent.click(screen.getByRole("button", { name: "Prices" }));
  expect(await screen.findByRole("dialog", { name: "Prices" })).toHaveTextContent("Prices - Parks.pdf");
  expect(adminFetch.mock.calls.at(-1)[0]).toBe("/admin/bid-desk/b1/draft/packet?part=prices");
});

it("Approve sends the packet on the page, then says it is not turned in and what is not in it", async () => {
  show(complete(), vi.fn(), { dueAt: "2027-01-22T19:00:00Z" });
  adminFetch.mockReturnValueOnce(reply({ draft: complete({ packet: packet({ approved: true, by_hand: ["Bid bond", "Bid form"] }) }) }));
  fireEvent.click(button("Approve"));
  expect(await screen.findByText(/^Not turned in yet\. Due .*Jan 22/)).toBeInTheDocument();
  expect(saved()).toEqual({ packet: "p1" });
  expect(screen.getByText("Not in the packet: Bid bond, Bid form.")).toBeInTheDocument();
  expect(button("Approve")).not.toBeInTheDocument();
  expect(button("Submitted")).toBeEnabled();
});

it("a refused Approve keeps its reason and shows the packet as it is now", async () => {
  show(complete());
  adminFetch.mockReturnValueOnce(reply({ error: "The packet changed. Check it again." }, false)).mockReturnValueOnce(reply({ draft: ready({ packet: packet({ id: "p2" }) }) }));
  fireEvent.click(button("Approve"));
  expect(await screen.findByRole("tab", { name: "Missing 2" })).toBeInTheDocument();
  expect(screen.getByText("The packet changed. Check it again.")).toBeInTheDocument();
});

it("changing an answer brings Approve back", async () => {
  show(complete({ packet: packet({ approved: true }) }));
  tab("Answers");
  const field = screen.getByLabelText("Legal name · p. 8");
  fireEvent.change(field, { target: { value: "Other LLC" } });
  adminFetch.mockReturnValueOnce(reply({ draft: complete({ packet: packet({ id: "p2" }), answers: [{ id: "fact:legal_name", name: "Legal name", value: "Other LLC", source: "typed", document: 1, page: 8 }] }) }));
  fireEvent.blur(field);
  await waitFor(() => expect(button("Approve")).toBeEnabled());
  expect(button("Submitted")).not.toBeInTheDocument();
});

it("Submitted uses the page's save and shows its refusal beside the button", async () => {
  const onSubmitted = vi.fn(async (say) => { say("Not saved: changed."); return false; });
  show(complete({ packet: packet({ approved: true }) }), vi.fn(), { onSubmitted });
  fireEvent.click(button("Submitted"));
  expect(await screen.findByText("Not saved: changed.")).toBeInTheDocument();
  await waitFor(() => expect(button("Submitted")).toBeEnabled());
});

it("a decided bid keeps Preview and offers nothing to approve or submit", () => {
  show(complete({ packet: packet({ approved: true }) }), vi.fn(), { bidStatus: "submitted" });
  expect(button("Preview")).toBeInTheDocument();
  expect(button("Approve")).not.toBeInTheDocument();
  expect(button("Submitted")).not.toBeInTheDocument();
  expect(screen.queryByText(/Not turned in/)).not.toBeInTheDocument();
});

it("Draft waits while a typed answer is not saved, so a new read cannot drop it", async () => {
  show(ready({ files: [...FILES, { id: "a2", name: "addendum.pdf" }] }));
  const draft = () => screen.getByRole("button", { name: "Draft" });
  expect(draft()).toBeEnabled();
  tab("Answers");
  const field = screen.getByLabelText("Legal name · p. 8");
  fireEvent.change(field, { target: { value: "Other LLC" } });
  adminFetch.mockReturnValueOnce(reply({ error: "No." }, false));
  fireEvent.blur(field);
  await screen.findByText("No.");
  expect(draft()).toBeDisabled();
  expect(field).toHaveValue("Other LLC");
});

it("opens Write with our approved words in the box, and saves what is there", async () => {
  const onDirtyChange = show(ready({ missing: [{ id: "narrative:rodents", name: "Rodent plan", fact: "", step: "write", start: "We number each trap.", document: 1, page: 4 }] }));
  fireEvent.click(screen.getByRole("button", { name: /: Rodent plan$/ }));
  const box = screen.getByLabelText("Answer");
  expect(box).toHaveValue("We number each trap.");
  expect(onDirtyChange).not.toHaveBeenCalledWith(true);
  fireEvent.change(box, { target: { value: "Calls in 9 hours. We number each trap." } });
  adminFetch.mockReturnValue(reply({ ok: true, draft: ready() }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(adminFetch).toHaveBeenCalled());
  expect(saved()).toMatchObject({ item_id: "narrative:rodents", value: "Calls in 9 hours. We number each trap." });
});
