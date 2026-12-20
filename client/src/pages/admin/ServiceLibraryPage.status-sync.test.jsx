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
vi.mock("./LawnProtocolCommandCenterPage", () => ({ default: () => <div /> }));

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

async function openService() {
  render(
    <MemoryRouter initialEntries={["/admin/service-library"]}>
      <ServiceLibraryPage />
    </MemoryRouter>,
  );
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

// Saves wait their turn, so a request goes out just after the tap.
const tap = (name) => act(async () => fireEvent.click(screen.getByRole("button", { name })));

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
    vi.spyOn(window, "alert").mockImplementation(() => {});
    stubCatalog({ ...base, base_price: "45.00" });
    await openService();
    const price = () => screen.getByRole("spinbutton", { name: "Price" });
    fireEvent.change(price(), { target: { value: "50" } });
    writeRow({ base_price: "55.00" });
    fireEvent.click(screen.getByRole("button", { name: /Active/ }));

    fireEvent.click(await screen.findByRole("button", { name: "Load the latest" }));
    await waitFor(() => expect(price()).toHaveValue(55));
    expect(window.alert).toHaveBeenCalledWith(`Status update failed: ${STALE}`);
    expect(puts).toEqual([]);
  });

  it("does not move an edit typed during a save onto a copy someone else saved next", async () => {
    stubCatalog({ ...base, base_price: "45.00" });
    await openService();
    const catalogFetch = fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, options) => {
        if (!options?.method) writeRow({ base_price: "55.00" });
        else fireEvent.change(screen.getByRole("spinbutton", { name: "Price" }), { target: { value: "50" } });
        return catalogFetch(url, options);
      }),
    );
    await renameAndSave();

    expect(await screen.findByRole("button", { name: "Load the latest" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(STALE);
    expect(puts).toEqual([{ name: "Renamed Service" }]);
    expect(rows[0].base_price).toBe("55.00");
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

  it("keeps a price put back during its own save, whatever an older reload shows first", async () => {
    stubCatalog({ ...base, base_price: "45.00" });
    await openService();
    const price = () => screen.getByRole("spinbutton", { name: "Price" });
    const requests = holdRequests();
    await tap(/Active/);
    await requests[0].release();
    fireEvent.change(price(), { target: { value: "50" } });
    await tap("Save Changes");
    await requests[2].handle();
    fireEvent.change(price(), { target: { value: "45" } });
    // The reload after the switch now shows the 50, before the save has answered.
    for (const next of [1, 2, 3]) await requests[next].release();

    expect(price()).toHaveValue(45);
    await tap("Save Changes");
    await requests[4].release();
    expect(puts).toEqual([{ is_active: false }, { base_price: 50 }, { base_price: 45 }]);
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
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeEnabled();

    for (const next of [2, 3]) await requests[next].release();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Second");
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeEnabled();
  });

  it("saves both when the header is switched while the form is still saving", async () => {
    vi.spyOn(window, "alert").mockImplementation(() => {});
    stubCatalog(base);
    await openService();
    const requests = holdRequests();
    await typeNameAndSave("Renamed Service");
    await tap(/Active/);
    expect(requests).toHaveLength(1);
    await requests[0].release();
    // The form's reload, then the switch that waited for the save.
    for (let next = 1; next < requests.length; next += 1) await requests[next].release();

    expect(puts).toEqual([{ name: "Renamed Service" }, { is_active: false }]);
    expect(window.alert).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("archives only the copy on the screen, and shows the newer one when there is one", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.spyOn(window, "alert").mockImplementation(() => {});
    stubCatalog({ ...base, base_price: "45.00" });
    await openService();
    writeRow({ base_price: "55.00" });
    await tap("Archive service");
    expect(window.alert).toHaveBeenCalledWith("Archive failed: " + STALE);
    expect(rows[0].is_archived).toBe(false);

    await waitFor(() => expect(screen.getByRole("spinbutton", { name: "Price" })).toHaveValue(55));
    await tap("Archive service");
    expect(rows[0].is_archived).toBe(true);
    expect(await screen.findByText("Archived")).toBeInTheDocument();
  });

  it("archives after a save that is still running, on the copy that save made", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.spyOn(window, "alert").mockImplementation(() => {});
    stubCatalog(base);
    await openService();
    const requests = holdRequests();
    await typeNameAndSave("Renamed Service");
    await tap("Archive service");
    expect(requests).toHaveLength(1);
    for (let next = 0; next < requests.length; next += 1) await requests[next].release();

    expect(window.alert).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ name: "Renamed Service", is_archived: true });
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
  });

  it("keeps the refusal when the latest copy could not be read", async () => {
    stubCatalog({ ...base, base_price: "45.00" });
    await openService();
    writeRow({ base_price: "55.00" });
    await typeNameAndSave("Renamed Service");
    const load = await screen.findByRole("button", { name: "Load the latest" });
    const catalogFetch = fetch;
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({ error: "Down" }) })));
    fireEvent.click(load);

    expect(await screen.findByText(/Service catalog unavailable: Down/)).toBeInTheDocument();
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

  it("keeps a checkbox change made while an earlier save is still running", async () => {
    stubCatalog(base);
    const catalogFetch = fetch;
    let releaseFirstPut;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, options) => {
        if (options?.method === "PUT" && !releaseFirstPut) {
          await new Promise((resolve) => {
            releaseFirstPut = resolve;
          });
        }
        return catalogFetch(url, options);
      }),
    );
    await openService();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Renamed Service" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(releaseFirstPut).toBeTypeOf("function"));
    fireEvent.click(screen.getByRole("checkbox", { name: "Active" }));
    releaseFirstPut();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).not.toHaveProperty("is_active");

    fireEvent.click(await screen.findByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1].is_active).toBe(false);
    expect(rows[0].is_active).toBe(false);
  });
});
