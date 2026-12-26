// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminFetch } from "../../utils/admin-fetch";
import AskedChart from "../admin/AskedChart";
import PinnedCharts from "./PinnedCharts";

vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));

const spec = { title: "Leads by source", chartType: "bar", x: "source", y: ["leads"], yFormat: "count", sql: "SELECT synthetic" };
const rows = [{ source: "Google", leads: 41 }, { source: "Yelp", leads: 12 }];
const widget = (over = {}) => ({ id: "w1", title: spec.title, chartSpec: spec, rows, fields: ["source", "leads"], ...over });

beforeEach(() => adminFetch.mockReset());
afterEach(cleanup);
const listed = (widgets) => adminFetch.mockResolvedValueOnce({ widgets });
const unpin = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Unpin Leads by source" }));
  fireEvent.click(await screen.findByRole("button", { name: "Unpin", exact: true }));
};

describe("pinned charts", () => {
  it("shows nothing when nothing is pinned", async () => {
    listed([]);
    const { container } = render(<PinnedCharts />);
    await waitFor(() => expect(adminFetch).toHaveBeenCalled());
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it("shows each chart with its headline, and one that could not load says so", async () => {
    listed([widget(), widget({ id: "w2", title: "Old chart", rows: [], fields: [], error: "Query failed to run." })]);
    render(<PinnedCharts />);
    expect(await screen.findByText("Google leads with 41")).toBeInTheDocument();
    expect(screen.getByText("Could not load")).toBeInTheDocument();
  });

  it("does not say a chart's name twice", async () => {
    listed([widget({ title: "Active customers", chartSpec: { ...spec, title: "Active customers", chartType: "kpi", x: null, y: ["n"] }, rows: [{ n: 412 }], fields: ["n"] })]);
    render(<PinnedCharts />);
    expect(await screen.findByText("Active customers: 412")).toBeInTheDocument();
    expect(screen.queryByText("Active customers")).not.toBeInTheDocument();
  });

  it("offers a retry when the list could not be read", async () => {
    adminFetch.mockRejectedValueOnce(new Error("Offline"));
    render(<PinnedCharts />);
    expect(await screen.findByText("Pinned charts could not be loaded.")).toBeInTheDocument();
    listed([widget()]);
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByText("Google leads with 41")).toBeInTheDocument();
    expect(screen.queryByText("Pinned charts could not be loaded.")).not.toBeInTheDocument();
  });

  it("keeps a chart the server would not unpin, says why, and drops it once it is gone", async () => {
    listed([widget()]);
    render(<PinnedCharts />);
    await screen.findByText("Google leads with 41");
    adminFetch.mockRejectedValueOnce(new Error("Try again."));
    await unpin();
    expect(await screen.findByText(/Could not unpin: Try again\./)).toBeInTheDocument();
    expect(screen.getByText("Google leads with 41")).toBeInTheDocument();
    adminFetch.mockResolvedValueOnce({ ok: true });
    listed([]);
    await unpin();
    await waitFor(() => expect(screen.queryByText("Google leads with 41")).not.toBeInTheDocument());
    expect(adminFetch).toHaveBeenCalledWith("/admin/dashboard/widgets/w1", { method: "DELETE" });
  });
});

describe("Pin in the answer", () => {
  const chart = { spec, rows, fields: ["source", "leads"], more: false, prompt: "Chart leads by source", alone: true };

  it("pins the query, once, and the Dashboard under it shows the chart", async () => {
    listed([]);
    render(<><AskedChart chart={chart} /><PinnedCharts /></>);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
    adminFetch.mockResolvedValueOnce({ widget: { id: "w5" } });
    listed([widget({ id: "w5" })]);
    fireEvent.click(screen.getByRole("button", { name: "Pin" }));
    expect(await screen.findByRole("button", { name: "Pinned" })).toBeDisabled();
    expect(await screen.findByRole("button", { name: "Unpin Leads by source" })).toBeInTheDocument();
    const [url, options] = adminFetch.mock.calls[1];
    expect([url, JSON.parse(options.body)]).toEqual(["/admin/dashboard/widgets", { title: spec.title, prompt: "Chart leads by source", sql: spec.sql, chartSpec: spec }]);
    // Folded and opened again: still pinned.
    cleanup();
    listed([]);
    render(<AskedChart chart={chart} />);
    expect(screen.getByRole("button", { name: "Pinned" })).toBeDisabled();
  });

  it("can be pinned again after its chart was unpinned on the Dashboard", async () => {
    listed([]);
    render(<><AskedChart chart={{ ...chart }} /><PinnedCharts /></>);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
    adminFetch.mockResolvedValueOnce({ widget: { id: "w9" } });
    listed([widget({ id: "w9" })]);
    fireEvent.click(screen.getByRole("button", { name: "Pin" }));
    await screen.findByRole("button", { name: "Unpin Leads by source" });
    adminFetch.mockResolvedValueOnce({ ok: true });
    listed([]);
    await unpin();
    expect(await screen.findByRole("button", { name: "Pin" })).toBeEnabled();
  });

  it("says why a pin failed and leaves Pin to try again; nothing found has no Pin", async () => {
    adminFetch.mockRejectedValueOnce(new Error("You can pin up to 24 charts. Remove one first."));
    render(<AskedChart chart={{ ...chart }} />);
    fireEvent.click(screen.getByRole("button", { name: "Pin" }));
    expect(await screen.findByText(/up to 24 charts/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pin" })).toBeEnabled();
    cleanup();
    render(<AskedChart chart={{ ...chart, rows: [] }} />);
    expect(screen.getByText("Nothing found")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pin" })).not.toBeInTheDocument();
  });
});
