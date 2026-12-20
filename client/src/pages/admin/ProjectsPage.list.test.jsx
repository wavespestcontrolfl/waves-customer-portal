// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

const popup = vi.hoisted(() => vi.fn(() => <div>Create report form</div>));
vi.mock("../../components/tech/CreateProjectModal", () => ({ default: popup }));
vi.mock("../../components/admin/IssueWarrantyDialog", () => ({ IssueWarrantyAction: () => null }));
vi.mock("../../components/tech/WdoIntelligenceBar", () => ({ default: () => null }));
vi.mock("../../components/tech/WdoSignaturePad", () => ({ default: () => null }));
vi.mock("../ProjectReportViewPage", () => ({ parseSections: () => null, TERMITE_COMPLIANCE_SECTIONS: [], TermiteNoticeSticker: () => null, CertificateOfCompliance: () => null }));
const phone = vi.hoisted(() => ({ value: false }));
vi.mock("../../hooks/useIsMobile", () => ({ default: () => phone.value }));

import ProjectsPage from "./ProjectsPage";

// What the two removed dropdowns offered.
const OLD_TYPE_FILTER = {
  wdo_inspection: "WDO", termite_inspection: "Termite", termite_treatment: "Termite Treatment", pest_inspection: "Pest",
  one_time_pest_treatment: "One-Time Pest", one_time_lawn_treatment: "One-Time Lawn", flea: "Flea", cockroach: "Cockroach",
  rodent_exclusion: "Rodent", rodent_trapping: "Rodent Trap", wildlife_trapping: "Wildlife", mosquito_event: "Mosquito Event",
  palm_injection: "Palm Injection", bed_bug: "Bed Bug", pre_treatment_termite_certificate: "Pre-Treat Cert",
};
const OLD_STATUS_FILTER = ["Draft", "Sent", "Closed"];
const types = {
  one_time_pest_treatment: { label: "One-Time Pest Treatment" },
  wdo_inspection: { label: "WDO Inspection", linkedCreationOnly: true },
  rodent_trapping: { label: "Rodent Trapping", appointmentManaged: true },
  tree_shrub: { label: "Tree & Shrub Service", appointmentManaged: true },
};
const report = (id, over = {}) => ({
  id, project_type: "rodent_trapping", status: "sent", customer_name: `Customer ${id}`, title: "", tech_name: "Fixture Technician", city: "Bradenton",
  address_line1: "100 Example Ave", project_date: "2026-12-10", created_at: new Date().toISOString(), photo_count: 0, findings: {}, ...over,
});
let reports; let answers; let asked;
const reply = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });

function mount({ role = "admin", entry = "/admin/projects" } = {}) {
  localStorage.getItem.mockImplementation((key) => ({ waves_admin_token: "synthetic-token", waves_admin_user: JSON.stringify({ role }) })[key] ?? null);
  return render(<MemoryRouter initialEntries={[entry]}><ProjectsPage /></MemoryRouter>);
}
const search = (text) => fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value: text } });
const rows = () => screen.queryAllByText(/^Customer /).map((node) => node.textContent.replace("Customer ", ""));

beforeEach(() => {
  _resetAdminReadCacheForTests();
  phone.value = false;
  popup.mockClear();
  reports = [report("a"), report("b", { project_type: "wdo_inspection", status: "draft" })];
  asked = [];
  answers = { list: () => reply({ projects: reports }), types: () => reply({ types }) };
  vi.stubGlobal("React", React);
  vi.stubGlobal("localStorage", { getItem: vi.fn() });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = String(url).replace(/^\/api/, "");
    asked.push(path);
    if (path === "/admin/projects/types") return answers.types();
    if (path.startsWith("/admin/projects?")) return answers.list(path);
    return reply({ error: "Report not found" }, 404);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Reports list", () => {
  it("asks for one list and shows a blank search box instead of filters", async () => {
    mount();
    await screen.findByText("Customer a");
    expect(asked.filter((path) => path.startsWith("/admin/projects?"))).toEqual(["/admin/projects?limit=500&offset=0"]);
    expect(screen.queryAllByRole("combobox")).toHaveLength(0);
    expect(screen.getByRole("searchbox", { name: "Search" })).not.toHaveAttribute("placeholder");
  });

  it("still reaches every row the status and type filters reached, by typing the same words", async () => {
    const keys = Object.keys(OLD_TYPE_FILTER);
    reports = keys.flatMap((type) => OLD_STATUS_FILTER.map((status) => report(`${type}.${status}`, { project_type: type, status: status.toLowerCase() })));
    mount();
    await screen.findByText(`Customer ${keys[0]}.Draft`);
    for (const [type, label] of Object.entries(OLD_TYPE_FILTER)) {
      search(label);
      expect(rows(), label).toEqual(expect.arrayContaining(OLD_STATUS_FILTER.map((status) => `${type}.${status}`)));
    }
    for (const status of OLD_STATUS_FILTER) {
      search(status);
      expect(rows(), status).toEqual(keys.map((type) => `${type}.${status}`));
      search(`wdo ${status}`);
      expect(rows()).toEqual([`wdo_inspection.${status}`]);
    }
  });

  it("says so when nothing matches, and when there are no reports", async () => {
    mount();
    await screen.findByText("Customer a");
    search("zzz");
    expect(screen.getByText("No reports match.")).toBeInTheDocument();
    cleanup();
    _resetAdminReadCacheForTests();
    reports = [];
    mount();
    expect(await screen.findByText("No reports yet.")).toBeInTheDocument();
  });

  it("keeps the overdue WDO warning and opens those drafts in one tap", async () => {
    reports = [report("a"), report("old", { project_type: "wdo_inspection", status: "draft", created_at: "2026-07-01T12:00:00.000Z" }), report("new", { project_type: "wdo_inspection", status: "draft" })];
    mount();
    expect(await screen.findByText("1 WDO draft is over 24 hours old")).toBeInTheDocument();
    expect(screen.getByText("Overdue draft")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(rows()).toEqual(["old"]);
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(rows()).toEqual(["a", "old", "new"]);
  });

  it("loads past the 500 the server answers at a time, so an old draft is still called out and found", async () => {
    const newest = Array.from({ length: 500 }, (_, index) => report(`n${index}`));
    const old = report("old", { project_type: "wdo_inspection", status: "draft", created_at: "2026-07-01T12:00:00.000Z" });
    answers.list = (path) => reply({ projects: path.endsWith("offset=500") ? [old] : newest });
    mount();
    expect(await screen.findByText("1 WDO draft is over 24 hours old")).toBeInTheDocument();
    search("overdue");
    expect(rows()).toEqual(["old"]);
  });

  it("updates the warning, badge and search together when an open draft passes 24 hours", async () => {
    vi.useFakeTimers();
    try {
      const created = Date.now() - 24 * 60 * 60 * 1000 + 60_000;
      reports = [report("late", { project_type: "wdo_inspection", status: "draft", created_at: new Date(created).toISOString() })];
      await act(async () => { mount(); });
      expect(rows()).toEqual(["late"]);
      search("overdue");
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(rows()).toEqual([]);
      expect(screen.queryByText(/over 24 hours old/)).not.toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(rows()).toEqual(["late"]);
      expect(screen.getByText("Overdue draft")).toBeInTheDocument();
      expect(screen.getByText("1 WDO draft is over 24 hours old")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows and finds a report without its own date by its Eastern day", async () => {
    reports = [report("evening", { project_date: null, created_at: "2026-12-20T02:00:00.000Z" })];
    mount();
    expect(await screen.findByText("Dec 19, 2026")).toBeInTheDocument();
    search("december 19");
    expect(rows()).toEqual(["evening"]);
  });

  it("shows a held report as held, because the customer does not have it yet", async () => {
    reports = [report("a", { project_type: "wdo_inspection", report_hold_status: "held" }), report("b", { report_hold_status: "released" })];
    mount();
    expect(await screen.findByText("Held")).toBeInTheDocument();
    search("held");
    expect(rows()).toEqual(["a"]);
    search("sent");
    expect(rows()).toEqual(["b"]);
  });

  it("names a type that has no short label instead of showing its code", async () => {
    reports = [report("a", { project_type: "tree_shrub" })];
    mount();
    expect(await screen.findByText("Tree & Shrub Service")).toBeInTheDocument();
    expect(screen.queryByText("tree_shrub")).toBeNull();
  });

  it("tries a failed list again, and keeps the rows on screen when a refresh fails", async () => {
    answers.list = () => reply({ error: "The list is not available." }, 500);
    mount();
    expect(await screen.findByText("The list is not available.")).toBeInTheDocument();
    expect(screen.queryByText("No reports yet.")).toBeNull();
    answers.list = () => reply({ projects: reports });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Customer a")).toBeInTheDocument();
    expect(screen.queryByText("The list is not available.")).toBeNull();
  });

  it("offers the report fields again after they fail, apart from the list", async () => {
    answers.types = () => reply({ error: "down" }, 500);
    mount();
    await screen.findByText("Customer a");
    expect(await screen.findByText("Could not load the report fields.")).toBeInTheDocument();
    answers.types = () => reply({ types });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText("Could not load the report fields.")).toBeNull());
    expect(asked.filter((path) => path.startsWith("/admin/projects?"))).toHaveLength(1);
  });

  it("starts a new report on the only type that can start here", async () => {
    mount();
    await screen.findByText("Customer a");
    fireEvent.click(screen.getByRole("button", { name: "New report" }));
    expect(popup.mock.calls.at(-1)[0]).toMatchObject({ defaultProjectType: "one_time_pest_treatment", allowedProjectTypes: ["one_time_pest_treatment"] });
  });

  it("offers no type while the registry is missing", async () => {
    answers.types = () => reply({ error: "down" }, 500);
    mount();
    await screen.findByText("Could not load the report fields.");
    fireEvent.click(screen.getByRole("button", { name: "New report" }));
    expect(popup.mock.calls.at(-1)[0]).toMatchObject({ defaultProjectType: "", allowedProjectTypes: [] });
  });

  it("gives a technician no New report button, which the server always refuses", async () => {
    mount({ role: "technician" });
    await screen.findByText("Customer a");
    expect(screen.queryByRole("button", { name: "New report" })).toBeNull();
  });

  it("gives an open report the whole phone, and the list back when it closes", async () => {
    phone.value = true;
    mount({ entry: "/admin/projects?projectId=a" });
    await waitFor(() => expect(asked).toContain("/admin/projects/a"));
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "New report" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /close|back/i }));
    expect(await screen.findByRole("searchbox", { name: "Search" })).toBeInTheDocument();
  });
});
