// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useIsMobile", () => ({ default: () => false }));
vi.mock("../../components/admin/MobileServiceLibrary", () => ({
  default: () => <div>Mobile services workspace</div>,
}));

import ServiceLibraryPage from "./ServiceLibraryPage";

const STALE = "This service changed since you opened it. Check the latest values, then make your change again.";
let rows;
let puts;
let version;

function writeRow(patch) {
  version += 1;
  rows[0] = { ...rows[0], ...patch, updated_at: new Date(Date.UTC(2026, 11, 19, 15, 0, version)).toISOString() };
}

// Fake catalog: GET lists rows; PUT merges only the fields it carries, DELETE
// archives, and both refuse a copy that is older than the row.
function stubCatalog(initial) {
  version = 0;
  rows = [initial];
  puts = [];
  writeRow({});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, options) => {
      if (options?.method) {
        const { expected_updated_at: opened, ...body } = JSON.parse(options.body ?? "{}");
        if (opened && opened !== rows[0].updated_at)
          return { ok: false, status: 409, json: async () => ({ error: STALE, code: "record_changed" }) };
        if (options.method === "DELETE") {
          writeRow({ is_active: false, is_archived: true });
          return { ok: true, json: async () => ({ success: true }) };
        }
        puts.push(body);
        writeRow(body);
        const row = rows[0];
        return { ok: true, json: async () => row };
      }
      const list = structuredClone({ services: rows, total: rows.length });
      return { ok: true, json: async () => list };
    }),
  );
}

const base = {
  id: "fixture-service",
  name: "Fixture Pest Service",
  category: "pest_control",
  billing_type: "recurring",
  is_active: true,
  is_archived: false,
};

async function openService(view) {
  render(
    <MemoryRouter initialEntries={["/admin/service-library"]}>
      <ServiceLibraryPage />
    </MemoryRouter>,
  );
  if (view) fireEvent.click(await screen.findByRole("button", { name: view }));
  fireEvent.click(await screen.findByText(base.name));
}

// Every request waits: handle() lets the server act on it, release() lets its reply arrive.
function holdRequests() {
  const server = fetch;
  const held = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (url, options) =>
        new Promise((resolve) => {
          let reply;
          const handle = () => (reply ??= server(url, options));
          held.push({ handle, release: () => act(async () => resolve(await handle())) });
        }),
    ),
  );
  return held;
}

const tap = (name) => act(async () => fireEvent.click(screen.getByRole("button", { name })));
const inDialog = (name) =>
  act(async () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name })));
async function archiveService() {
  await tap("Archive service");
  await inDialog("Archive");
}
const alerts = () => screen.queryAllByRole("alert").map((el) => el.textContent);
const follows = (first, second) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

function typeNameAndSave(name) {
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: name } });
  return tap("Save Changes");
}

async function renameAndSave() {
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
    target: { value: "Renamed Service" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(puts.some((p) => p.name === "Renamed Service")).toBe(true));
  return puts.find((p) => p.name === "Renamed Service");
}

describe("ServiceLibraryPage status sync", () => {
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1400 });
    // The confirm step puts the page back where it was on close; jsdom has no scrolling.
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps a header deactivation when the form is saved afterwards", async () => {
    stubCatalog(base);
    await openService();
    fireEvent.click(screen.getByRole("button", { name: /Active/ }));
    await waitFor(() => expect(rows[0].is_active).toBe(false));
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Active" })).not.toBeChecked(),
    );

    const payload = await renameAndSave();
    expect(payload).not.toHaveProperty("is_active");
    expect(payload).not.toHaveProperty("is_archived");
    expect(rows[0].is_active).toBe(false);
  });

  it("does not re-archive a restored service on the next save", async () => {
    stubCatalog({ ...base, is_active: false, is_archived: true });
    render(
      <MemoryRouter initialEntries={["/admin/service-library"]}>
        <ServiceLibraryPage />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /^Archived/ }));
    fireEvent.click(await screen.findByText(base.name));
    fireEvent.click(await screen.findByRole("button", { name: "Restore service" }));
    await waitFor(() => expect(rows[0].is_archived).toBe(false));
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Active" })).toBeChecked(),
    );

    const payload = await renameAndSave();
    expect(payload).not.toHaveProperty("is_archived");
    expect(payload).not.toHaveProperty("is_active");
    expect(rows[0].is_archived).toBe(false);
  });

  it("refuses an edit typed over an older copy until the latest is loaded", async () => {
    stubCatalog({ ...base, is_taxable: false, base_price: "45.00", short_name: null });
    await openService();
    writeRow({ is_taxable: true, base_price: "55.00" });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Renamed Service" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(STALE);
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Renamed Service");
    expect(screen.queryByRole("button", { name: "Save Changes" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Load the latest" }));
    await waitFor(() =>
      expect(screen.getByRole("spinbutton", { name: "Price" })).toHaveValue(55),
    );
    expect(screen.getByRole("checkbox", { name: "Taxable" })).toBeChecked();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(base.name);
    expect(puts).toEqual([]);

    expect(await renameAndSave()).toEqual({ name: "Renamed Service" });
    expect(rows[0]).toMatchObject({ is_taxable: true, base_price: "55.00" });
  });

  it("keeps an unsaved edit when the header status is switched, and saves it after", async () => {
    stubCatalog(base);
    await openService();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Renamed Service" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Active/ }));
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Active" })).not.toBeChecked(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(puts).toEqual([{ is_active: false }, { name: "Renamed Service" }]));
  });

  it("never carries an unsaved price over someone else's through the header switch", async () => {
    stubCatalog({ ...base, base_price: "45.00" });
    await openService();
    const price = () => screen.getByRole("spinbutton", { name: "Price" });
    fireEvent.change(price(), { target: { value: "50" } });
    writeRow({ base_price: "55.00" });
    fireEvent.click(screen.getByRole("button", { name: /Active/ }));

    fireEvent.click(await screen.findByRole("button", { name: "Load the latest" }));
    await waitFor(() => expect(price()).toHaveValue(55));
    const refusal = screen.getByText(`Status update failed: ${STALE}`);
    expect(refusal.closest('[role="alert"]')).not.toBeNull();
    // Said under the status switch, above the form.
    expect(follows(screen.getByRole("button", { name: /Active/ }), refusal)).toBe(true);
    expect(follows(refusal, price())).toBe(true);
    expect(puts).toEqual([]);

    await tap(/Active/);
    expect(puts).toEqual([{ is_active: false }]);
    expect(alerts()).toEqual([]); // the next write takes the old refusal away
  });

  it.each([
    ["the list reloads", async () => {}, []],
    ["the list reloads while a status switch runs", () => tap(/Active/), [`Status update failed: ${STALE}`]],
  ])("does not move an edit onto a copy someone else saved when %s", async (_when, alongside, refusals) => {
    stubCatalog({ ...base, base_price: "45.00" });
    await openService();
    const requests = holdRequests();
    await typeNameAndSave("Renamed Service");
    await requests[0].release();
    fireEvent.change(screen.getByRole("spinbutton", { name: "Price" }), { target: { value: "50" } });
    writeRow({ base_price: "55.00" });
    await alongside();
    for (let next = 1; next < requests.length; next += 1) await requests[next].release();

    expect(alerts()).toEqual([...refusals, STALE]);
    expect(screen.getByRole("button", { name: "Load the latest" })).toBeEnabled();
    expect(puts).toEqual([{ name: "Renamed Service" }]);
  });

  it("ignores a reload that was read before the latest save", async () => {
    stubCatalog(base);
    await openService();
    const requests = holdRequests();
    await typeNameAndSave("First");
    await requests[0].release();
    await requests[1].handle();
    await typeNameAndSave("Second");
    await requests[2].release();
    await requests[3].release();
    await requests[1].release();

    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Second");
    expect(screen.getByRole("heading", { level: 2, name: "Second" })).toBeInTheDocument();
    expect(screen.queryByText("First")).not.toBeInTheDocument();
    await typeNameAndSave("Third");
    await requests[4].release();
    expect(puts).toEqual([{ name: "First" }, { name: "Second" }, { name: "Third" }]);
  });

  it("does not mistake its own save for someone else's when a reload reads it first", async () => {
    stubCatalog(base);
    await openService();
    const requests = holdRequests();
    await tap(/Active/);
    await requests[0].release();
    await typeNameAndSave("Renamed Service");
    await requests[2].handle();
    await requests[1].release();
    await requests[2].release();
    await requests[3].release();

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeDisabled();
    expect(rows[0]).toMatchObject({ name: "Renamed Service", is_active: false });
  });

  it("shows a switched status from the answer, so a failed reload never turns the next switch around", async () => {
    stubCatalog(base);
    await openService();
    const catalogFetch = fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, options) =>
        options?.method ? catalogFetch(url, options) : { ok: false, status: 503, json: async () => ({ error: "Down" }) },
      ),
    );
    await tap(/Active/);
    expect(await screen.findByText(/Service catalog unavailable: Down/)).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Active" })).not.toBeChecked();
    await tap(/○ Inactive/);
    expect(puts).toEqual([{ is_active: false }, { is_active: true }]);
  });

  it("takes a copy someone else saved that arrived during a refused status switch", async () => {
    stubCatalog({ ...base, base_price: "45.00" });
    await openService();
    const requests = holdRequests();
    await typeNameAndSave("Renamed Service");
    await requests[0].release();
    writeRow({ base_price: "55.00" });
    await tap(/Active/);
    for (const next of [1, 2]) await requests[next].release();

    expect(requests).toHaveLength(4); // the read after the refusal has no answer yet
    expect(screen.getByRole("spinbutton", { name: "Price" })).toHaveValue(55);
    // Only the refused switch is said: the form calls the copy it took nothing.
    expect(alerts()).toEqual([`Status update failed: ${STALE}`]);
  });

  it("does not call a status switch that has no answer yet someone else's change", async () => {
    stubCatalog(base);
    await openService();
    const requests = holdRequests();
    await typeNameAndSave("First");
    await requests[0].release();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Second" } });
    await tap(/Active/);
    await requests[2].handle();
    await requests[1].release();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    for (const next of [2, 3]) await requests[next].release();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Second");
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeEnabled();
  });

  it.each([
    ["a save", base, () => typeNameAndSave("Renamed Service")],
    ["a status switch", base, () => tap(/Active/)],
    ["an archive", base, archiveService],
    ["a restore", { ...base, is_active: false, is_archived: true }, () => tap("Restore service")],
  ])("locks the whole pane while %s runs, so no second write starts and nothing typed is lost", async (_what, row, start) => {
    stubCatalog(row);
    await openService(row.is_archived && /^Archived/);
    const requests = holdRequests();
    await start();
    const pane = within(screen.getByRole("region", { name: "Service details" }));
    for (const control of [pane.getByRole("textbox", { name: "Name" }), ...pane.getAllByRole("button")])
      expect(control).toBeDisabled();

    await requests[0].release();
    for (const box of pane.queryAllByRole("textbox", { name: "Name" })) expect(box).toBeEnabled();
  });

  it("archives nothing when the archive question is answered Cancel", async () => {
    stubCatalog(base);
    await openService();
    await tap("Archive service");
    expect(screen.getByRole("dialog")).toHaveTextContent(`Archive "${base.name}"?`);
    await inDialog("Cancel");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(fetch.mock.calls.filter(([, options]) => options?.method)).toEqual([]);
    expect(rows[0].is_archived).toBe(false);
  });

  it("archives only the copy on the screen, and shows the newer one when there is one", async () => {
    stubCatalog({ ...base, base_price: "45.00" });
    await openService();
    writeRow({ base_price: "55.00" });
    await archiveService();
    const refusal = screen.getByText("Archive failed: " + STALE);
    expect(refusal.closest('[role="alert"]')).not.toBeNull();
    // Said above the Archive button, below the form.
    expect(follows(screen.getByRole("textbox", { name: "Name" }), refusal)).toBe(true);
    expect(follows(refusal, screen.getByRole("button", { name: "Archive service" }))).toBe(true);
    expect(rows[0].is_archived).toBe(false);

    await waitFor(() => expect(screen.getByRole("spinbutton", { name: "Price" })).toHaveValue(55));
    await archiveService();
    expect(rows[0].is_archived).toBe(true);
    expect(await screen.findByText("Archived")).toBeInTheDocument();
  });

  it("locks a new service while it is being created, so nothing typed then is lost", async () => {
    stubCatalog(base);
    await openService();
    const requests = holdRequests();
    fireEvent.click(screen.getByRole("button", { name: "Add Service" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "New Service" } });
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await tap("Create Service");
    expect(requests).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "Name" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add Service" })).toBeDisabled();
    expect(within(screen.getByRole("region", { name: "Services" })).getAllByRole("button")[0]).toBeDisabled();
  });

  it("locks the whole catalog while a service saves, so no other service can be picked", async () => {
    stubCatalog(base);
    await openService();
    const requests = holdRequests();
    const controls = () => [
      screen.getByRole("searchbox"),
      screen.getByRole("button", { name: /^All Services/ }),
      within(screen.getByRole("region", { name: "Services" })).getAllByRole("button")[0],
      screen.getByRole("button", { name: "Add Service" }),
    ];
    controls().forEach((control) => expect(control).toBeEnabled());
    await typeNameAndSave("Renamed Service");
    expect(requests).toHaveLength(1);
    controls().forEach((control) => expect(control).toBeDisabled());

    await requests[0].release();
    await waitFor(() => expect(requests).toHaveLength(2));
    await requests[1].release();
    controls().forEach((control) => expect(control).toBeEnabled());
    expect(rows[0].name).toBe("Renamed Service");
  });

  it.each([
    ["could not be read", { ok: false, status: 503, json: async () => ({ error: "Down" }) }],
    ["has lost the service", { ok: true, json: async () => ({ services: [], total: 0 }) }],
  ])("keeps the refusal and the draft when the latest list %s", async (_case, answer) => {
    stubCatalog({ ...base, base_price: "45.00" });
    await openService();
    writeRow({ base_price: "55.00" });
    await typeNameAndSave("Renamed Service");
    const load = await screen.findByRole("button", { name: "Load the latest" });
    const catalogFetch = fetch;
    vi.stubGlobal("fetch", vi.fn(async () => answer));
    fireEvent.click(load);

    expect(await screen.findByText("The latest values did not load. Try again.")).toBeInTheDocument();
    expect(screen.queryByText("Latest values loaded")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Renamed Service");
    expect(screen.queryByRole("button", { name: "Save Changes" })).not.toBeInTheDocument();

    vi.stubGlobal("fetch", catalogFetch);
    await waitFor(() => expect(screen.getByRole("button", { name: "Load the latest" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Load the latest" }));
    await waitFor(() => expect(screen.getByRole("spinbutton", { name: "Price" })).toHaveValue(55));
    expect(screen.getByText("Latest values loaded")).toBeInTheDocument();
    expect(puts).toEqual([]);
  });

  it("lists only what the search finds on a desktop, and leaves the open form beside it", async () => {
    stubCatalog(base);
    await openService();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "nothing like it" } });
    const list = screen.getByRole("region", { name: "Services" });
    expect(list).toHaveTextContent("0 services");
    expect(within(list).queryByText(base.name)).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(base.name);
  });

  it("keeps the tablet form open when a save takes the service out of the search", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    stubCatalog(base);
    await openService();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "fixture" } });
    await typeNameAndSave("Renamed Service");
    await waitFor(() => expect(screen.getByRole("heading", { level: 2, name: "Renamed Service" })).toBeInTheDocument());
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Renamed Service");
  });

  it("keeps the tablet form open when the latest copy has left the current view", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    stubCatalog(base);
    await openService();
    writeRow({ is_active: false });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Renamed Service" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Renamed Service");

    fireEvent.click(screen.getByRole("button", { name: "Load the latest" }));
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Active" })).not.toBeChecked(),
    );
  });

  it("can put a duration back after saving a new one, before the list has reloaded", async () => {
    stubCatalog({ ...base, default_duration_minutes: 60 });
    await openService();
    const catalogFetch = fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options) => (options?.method ? catalogFetch(url, options) : new Promise(() => {}))),
    );
    const duration = screen.getByRole("spinbutton", { name: "Duration (min)" });
    for (const [count, minutes] of [[1, 45], [2, 60]]) {
      fireEvent.change(duration, { target: { value: String(minutes) } });
      fireEvent.click(await screen.findByRole("button", { name: "Save Changes" }));
      await waitFor(() => expect(puts).toHaveLength(count));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Save Changes" })).toBeDisabled(),
      );
    }
    expect(puts).toEqual([
      { default_duration_minutes: 45 },
      { default_duration_minutes: 60 },
    ]);
  });

  it("sends a closeout rule only when it was really changed", async () => {
    stubCatalog({ ...base, requires_customer_notice: false, closeout_requirements_source: "inferred_v1" });
    await openService();
    const notice = screen.getByRole("checkbox", { name: "Customer notice" });
    fireEvent.click(notice);
    fireEvent.click(notice);
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeDisabled();
    fireEvent.click(notice);
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(puts).toEqual([{ requires_customer_notice: true }]));
  });

  it("still sends is_active when the form checkbox is changed", async () => {
    stubCatalog(base);
    await openService();
    fireEvent.click(screen.getByRole("checkbox", { name: "Active" }));

    const payload = await renameAndSave();
    expect(payload.is_active).toBe(false);
    expect(payload).not.toHaveProperty("is_archived");
  });

  it("keeps a checkbox edit when the header status changes underneath", async () => {
    stubCatalog(base);
    await openService();
    fireEvent.click(screen.getByRole("checkbox", { name: "Active" }));
    fireEvent.click(screen.getByRole("button", { name: /Active/ }));
    await waitFor(() => expect(rows[0].is_active).toBe(false));
    fireEvent.click(screen.getByRole("checkbox", { name: "Active" }));
    expect(screen.getByRole("checkbox", { name: "Active" })).toBeChecked();

    const payload = await renameAndSave();
    expect(payload.is_active).toBe(true);
  });

  it("keeps a checkbox change made after a save, before the list has reloaded", async () => {
    stubCatalog(base);
    await openService();
    const requests = holdRequests();
    await typeNameAndSave("Renamed Service");
    await requests[0].release();
    fireEvent.click(screen.getByRole("checkbox", { name: "Active" }));
    await requests[1].release();
    expect(screen.getByRole("checkbox", { name: "Active" })).not.toBeChecked();

    await tap("Save Changes");
    await requests[2].release();
    expect(puts).toEqual([{ name: "Renamed Service" }, { is_active: false }]);
  });
});
