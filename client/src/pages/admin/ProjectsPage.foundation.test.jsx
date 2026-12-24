// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock("../../hooks/useIsMobile", () => ({ default: () => viewport.mobile }));
vi.mock("../../components/tech/CreateProjectModal", () => ({ default: ({ onClose }) => <div role="dialog" aria-label="Create report"><button onClick={onClose}>Cancel creation</button></div> }));
vi.mock("../../components/tech/WdoIntelligenceBar", () => ({ default: () => <div>WDO intelligence fixture</div> }));
vi.mock("../../components/tech/WdoSignaturePad", () => ({ default: () => <div>WDO signature fixture</div> }));
vi.mock("../ProjectReportViewPage", () => ({ parseSections: () => null, TERMITE_COMPLIANCE_SECTIONS: {} }));

import ProjectsPage, { PhotoThumb, ProjectDetail } from "./ProjectsPage";

const project = {
  id: "project-1",
  project_type: "pest_inspection",
  customer_id: "customer-1",
  customer_name: "Synthetic customer",
  title: "Synthetic inspection",
  project_date: "2026-09-10",
  created_at: "2026-09-10T12:00:00.000Z",
  tech_name: "Fixture technician",
  status: "draft",
  photo_count: 0,
  findings: { scope: "Kitchen inspection complete" },
  recommendations: "Monitor the kitchen and schedule follow-up treatment.",
  delivery_channels: null,
};

const types = {
  pest_inspection: { label: "Pest inspection", findingsFields: [{ key: "scope", label: "Inspection scope", type: "text", required: true }] },
  wdo_inspection: { label: "WDO inspection", appointmentManaged: true, linkedCreationOnly: true, findingsFields: [] },
};
let projectPhotos;

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function fixtureFor(url, options = {}) {
  const path = String(url).replace(/^\/api/, "");
  const body = options.body ? JSON.parse(options.body) : null;
  if (path.startsWith("/admin/projects?")) return { projects: [project] };
  if (path === "/admin/projects/types") return { types };
  if (path === "/admin/projects/project-1/activity") return { activity: [{ id: "event-1", action: "project_created", description: "Synthetic report created.", actor_name: "Fixture technician", created_at: "2026-09-10T12:00:00.000Z" }] };
  if (path === "/admin/projects/project-1" && (!options.method || options.method === "GET")) return { project, photos: projectPhotos, upcomingAppointment: null, closeoutPreview: { canClose: true, billing: { required: false }, followup: { required: false }, portal: { attached: false }, serviceCompletion: { linked: false } } };
  if (path === "/admin/projects/project-1" && options.method === "PUT") return { success: true, received: body };
  if (/^\/admin\/projects\/project-1\/photos\/[^/]+\/url$/.test(path)) return { url: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" };
  if (/^\/admin\/projects\/project-1\/photos\/[^/]+$/.test(path) && options.method === "PUT") return { success: true, received: body };
  if (path === "/admin/projects/project-1/send" && body?.dry_run) return { email_routing: { recipient: "customer@example.invalid", report_copies: [] } };
  if (path === "/admin/projects/project-1/send") return { sent: true, report_url: "/report/project/synthetic", channels: { email: { ok: true }, sms: { ok: true } } };
  if (path === "/admin/projects/project-1/send-prep-guide") return { template_key: "pest-inspection-prep" };
  if (path === "/admin/projects/project-1/send-portal-invite") return { success: true };
  if (path === "/admin/projects/project-1/close") return { serviceCompleted: false, portalAttached: false };
  throw new Error(`Unexpected synthetic request: ${options.method || "GET"} ${path}`);
}

function mount(entry = "/admin/projects?projectId=project-1", role = "admin") {
  localStorage.getItem.mockImplementation((key) => key === "waves_admin_token" ? "synthetic-token" : key === "waves_admin_user" ? JSON.stringify({ role }) : null);
  return render(<MemoryRouter initialEntries={[entry]}><ProjectsPage /></MemoryRouter>);
}

async function openPreview() {
  fireEvent.click(await screen.findByRole("button", { name: "Preview report" }));
  return screen.findByText("Customer report preview");
}

beforeEach(() => {
  projectPhotos = [];
  vi.stubGlobal("React", React);
  vi.stubGlobal("localStorage", { getItem: vi.fn() });
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => response(fixtureFor(url, options))));
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Reports Tier 2 token pass", () => {
  it("renders the preserved deep-linked workspace with a readable list row", async () => {
    mount();
    expect(await screen.findByRole("heading", { name: "Documents", level: 1 })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Synthetic customer", level: 2 })).toBeInTheDocument();
    expect(screen.getByText("Synthetic report created.")).toBeInTheDocument();
    const projectRow = screen.getByRole("button", { name: /Synthetic customer/ });
    const status = within(projectRow).getByText("Draft");
    expect(status).toHaveClass("text-14");
    expect(status).not.toHaveClass("uppercase");
    expect(projectRow).toHaveClass("text-14");
    expect(projectRow).toHaveAttribute("aria-current", "true");
    expect(within(projectRow).getByText("Synthetic inspection")).toBeInTheDocument();
  });

  it("previews Poison Control and the applicator ID exactly as the sent report prints them", async () => {
    const saved = { ...project };
    Object.assign(project, { poison_control: true, applicator_name: "Alex", applicator_fdacs_id: "JE000001" });
    try {
      mount();
      await openPreview();
      const block = await screen.findByTestId("preview-poison-control");
      expect(block.querySelector('a[href="tel:+18002221222"]')).not.toBeNull();
      expect(within(block).getByTestId("preview-applicator-id")).toHaveTextContent("Applicator: Alex · FDACS ID card #JE000001");
    } finally {
      for (const key of Object.keys(project)) delete project[key];
      Object.assign(project, saved);
    }
  });

  it("previews no Poison Control block without the server verdict", async () => {
    mount();
    await openPreview();
    expect(screen.queryByTestId("preview-poison-control")).toBeNull();
  });

  it("previews the words on screen, before they are saved", async () => {
    mount();
    fireEvent.change(await screen.findByLabelText("Report title"), { target: { value: "Unsaved synthetic title" } });
    await openPreview();
    const preview = screen.getByRole("dialog", { name: "Report preview" });
    expect(preview).toHaveTextContent("Unsaved synthetic title");
    fireEvent.click(within(preview).getByRole("button", { name: "Close" }));
    expect(screen.queryByText("Customer report preview")).toBeNull();
    expect(screen.getByLabelText("Report title")).toHaveValue("Unsaved synthetic title");
  });

  it("names what the report still needs, and nothing once it is complete", async () => {
    mount();
    const date = await screen.findByLabelText("Inspection / project date");
    expect(screen.queryByText(/^Missing:/)).toBeNull();
    fireEvent.change(date, { target: { value: "" } });
    expect(screen.getByText("Missing: Inspection date")).toBeInTheDocument();
  });

  it("shows a refused save in the bar that stays in view", async () => {
    fetch.mockImplementation(async (url, options = {}) => (options.method === "PUT"
      ? response({ error: "Synthetic refusal" }, 422)
      : response(fixtureFor(url, options))));
    mount();
    fireEvent.change(await screen.findByLabelText("Report title"), { target: { value: "Changed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const message = await screen.findByText("Synthetic refusal");
    expect(message.closest(".sticky")).toContainElement(screen.getByRole("heading", { name: "Synthetic customer", level: 2 }));
  });

  it("offers no standalone New report button (reports start from scheduled visits)", async () => {
    mount("/admin/projects");
    await screen.findByText("Synthetic customer");
    expect(screen.queryByRole("button", { name: "New report" })).toBeNull();
  });

  it("preserves project edit and two-step report-send payloads", async () => {
    mount();
    const title = await screen.findByLabelText("Report title");
    fireEvent.change(title, { target: { value: "Updated synthetic inspection" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => {
      const call = fetch.mock.calls.find(([url, options]) => url === "/api/admin/projects/project-1" && options?.method === "PUT");
      expect(JSON.parse(call[1].body)).toEqual({ title: "Updated synthetic inspection", project_date: "2026-09-10", findings: { scope: "Kitchen inspection complete" }, recommendations: "Monitor the kitchen and schedule follow-up treatment." });
    });

    const sendReport = screen.getByRole("button", { name: "Send report" });
    await waitFor(() => expect(sendReport).not.toBeDisabled());
    fireEvent.click(sendReport);
    expect(await screen.findByRole("dialog", { name: "Confirmation" })).toHaveTextContent("Email to: customer@example.invalid");
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await screen.findByText(/Report delivered/);
    const sendCalls = fetch.mock.calls.filter(([url, options]) => url === "/api/admin/projects/project-1/send" && options?.method === "POST");
    // The send carries what the operator confirmed: no early release of a held report, and a first send (not a resend).
    expect(sendCalls.map(([, options]) => JSON.parse(options.body))).toEqual([{ dry_run: true }, { expected_hold: "none", expected_sent: false }]);
  });

  it("lets a technician send the report alone, and keeps invoices and closing with the office", async () => {
    mount("/admin/projects?projectId=project-1", "technician");
    await screen.findByRole("button", { name: "Preview report" });
    expect(screen.queryByRole("button", { name: /invoice/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send report" }));
    const question = await screen.findByRole("dialog", { name: "Confirmation" });
    expect(question).toHaveTextContent("Email to: customer@example.invalid");
    expect(question).not.toHaveTextContent("finish this service");
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await screen.findByText(/Report delivered/);
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/close"))).toBe(false);
    expect(screen.queryByRole("button", { name: "Close project" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Portal invite" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
  });
});

describe("Project photo caption dirty signal", () => {
  const photos = [
    { id: "photo-1", caption: "Front entry", category: "exterior" },
    { id: "photo-2", caption: "Kitchen", category: "interior" },
  ];
  const renderDetail = (onDirtyChange, canAdminActions = false) => render(<MemoryRouter><ProjectDetail
    projectId="project-1" typesRegistry={types} onClose={vi.fn()} onDirtyChange={onDirtyChange} canAdminActions={canAdminActions}
  /></MemoryRouter>);

  it("keeps separate caption drafts dirty until each one is cancelled", async () => {
    projectPhotos = photos;
    const onDirtyChange = vi.fn();
    renderDetail(onDirtyChange);

    const editButtons = await screen.findAllByRole("button", { name: "Edit caption" });
    fireEvent.click(editButtons[0]);
    fireEvent.change(screen.getByPlaceholderText("Photo caption"), { target: { value: "Front entry changed" } });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

    fireEvent.click(screen.getByRole("button", { name: "Edit caption" }));
    fireEvent.change(screen.getAllByPlaceholderText("Photo caption")[1], { target: { value: "Kitchen changed" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel caption edit" })[0]);
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

    fireEvent.click(screen.getByRole("button", { name: "Cancel caption edit" }));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  it("keeps another caption draft mounted and dirty while one caption saves", async () => {
    projectPhotos = photos;
    const onDirtyChange = vi.fn();
    renderDetail(onDirtyChange);

    const editButtons = await screen.findAllByRole("button", { name: "Edit caption" });
    fireEvent.click(editButtons[0]);
    fireEvent.change(screen.getByPlaceholderText("Photo caption"), { target: { value: "Front entry saved" } });
    fireEvent.click(screen.getByRole("button", { name: "Edit caption" }));
    fireEvent.change(screen.getAllByPlaceholderText("Photo caption")[1], { target: { value: "Kitchen remains pending" } });

    fireEvent.click(screen.getAllByRole("button", { name: "Save caption" })[0]);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      "/api/admin/projects/project-1/photos/photo-1",
      expect.objectContaining({ method: "PUT" }),
    ));
    expect(await screen.findByDisplayValue("Kitchen remains pending")).toBeInTheDocument();
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
  });

  it("keeps a caption draft when a successful report save has a failed background refresh", async () => {
    projectPhotos = [photos[0]];
    const onDirtyChange = vi.fn();
    let detailReads = 0;
    fetch.mockImplementation(async (url, options = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1" && (!options.method || options.method === "GET")) {
        detailReads += 1;
        if (detailReads > 1) return response({ error: "Refresh unavailable" }, 503);
      }
      return response(fixtureFor(url, options));
    });
    renderDetail(onDirtyChange);

    fireEvent.click(await screen.findByRole("button", { name: "Edit caption" }));
    fireEvent.change(screen.getByPlaceholderText("Photo caption"), { target: { value: "Pending through refresh" } });
    fireEvent.change(screen.getByLabelText("Report title"), { target: { value: "Saved report title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await screen.findByText("Changes saved.");
    expect(screen.getByDisplayValue("Pending through refresh")).toBeInTheDocument();
    expect(screen.queryByText("Project unavailable.")).not.toBeInTheDocument();
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
  });

  it("keeps newer field edits made during a successful save refresh", async () => {
    const onDirtyChange = vi.fn();
    let detailReads = 0;
    let finishRefresh;
    const refresh = new Promise((resolve) => { finishRefresh = resolve; });
    fetch.mockImplementation(async (url, options = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1" && (!options.method || options.method === "GET") && ++detailReads > 1) {
        return refresh;
      }
      return response(fixtureFor(url, options));
    });
    renderDetail(onDirtyChange);

    fireEvent.change(await screen.findByLabelText("Report title"), { target: { value: "First saved title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(detailReads).toBe(2));
    fireEvent.change(screen.getByLabelText("Report title"), { target: { value: "Newer unsaved title" } });
    finishRefresh(response(fixtureFor("/api/admin/projects/project-1")));

    await screen.findByText("Changes saved.");
    expect(screen.getByLabelText("Report title")).toHaveValue("Newer unsaved title");
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
  });

  it("hydrates canonical project values when no newer edit occurs during save", async () => {
    const onDirtyChange = vi.fn();
    let saved = false;
    fetch.mockImplementation(async (url, options = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1" && options.method === "PUT") saved = true;
      if (saved && path === "/admin/projects/project-1" && (!options.method || options.method === "GET")) {
        return response({ ...fixtureFor(url, options), project: { ...project, title: "Canonical report title" } });
      }
      return response(fixtureFor(url, options));
    });
    renderDetail(onDirtyChange);

    fireEvent.change(await screen.findByLabelText("Report title"), { target: { value: "  Unnormalized report title  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await screen.findByText("Changes saved.");
    expect(screen.getByLabelText("Report title")).toHaveValue("Canonical report title");
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  it("hydrates canonical project values after send autosaves pending edits", async () => {
    let saved = false;
    fetch.mockImplementation(async (url, options = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1" && options.method === "PUT") saved = true;
      if (saved && path === "/admin/projects/project-1" && (!options.method || options.method === "GET")) {
        return response({ ...fixtureFor(url, options), project: { ...project, title: "Canonical sent title" } });
      }
      return response(fixtureFor(url, options));
    });
    renderDetail(vi.fn(), true);

    fireEvent.change(await screen.findByLabelText("Report title"), { target: { value: "  Pending send title  " } });
    fireEvent.click(screen.getByRole("button", { name: "Send report" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send", exact: true }));

    await screen.findByText(/Report delivered/);
    expect(screen.getByLabelText("Report title")).toHaveValue("Canonical sent title");
  });

  it("hydrates canonical project values after AI autosave", async () => {
    let saved = false;
    fetch.mockImplementation(async (url, options = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1/ai-write") return response({ report: "Raw AI draft" });
      if (path === "/admin/projects/project-1" && options.method === "PUT") saved = true;
      if (saved && path === "/admin/projects/project-1" && (!options.method || options.method === "GET")) {
        return response({ ...fixtureFor(url, options), project: { ...project, recommendations: "Canonical AI draft" } });
      }
      return response(fixtureFor(url, options));
    });
    renderDetail(vi.fn(), true);

    fireEvent.change(await screen.findByLabelText("Recommendations / notes"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Write with AI" }));

    await screen.findByText("AI draft saved.");
    expect(screen.getByLabelText("Recommendations / notes")).toHaveValue("Canonical AI draft");
  });

  it("does not overwrite edits made while an AI draft is in flight", async () => {
    let finishDraft;
    const draft = new Promise((resolve) => { finishDraft = resolve; });
    fetch.mockImplementation(async (url, options = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1/ai-write") return draft;
      return response(fixtureFor(url, options));
    });
    renderDetail(vi.fn(), true);

    fireEvent.change(await screen.findByLabelText("Recommendations / notes"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Write with AI" }));
    await screen.findByRole("button", { name: "Drafting…" });
    fireEvent.change(screen.getByLabelText("Report title"), { target: { value: "Newer title" } });
    finishDraft(response({ report: "Stale AI draft" }));

    await screen.findByText("AI draft was not applied because the report changed while it was being drafted.");
    expect(screen.getByLabelText("Report title")).toHaveValue("Newer title");
    expect(screen.getByLabelText("Recommendations / notes")).toHaveValue("");
    expect(fetch.mock.calls.some(([url, options]) => url === "/api/admin/projects/project-1" && options?.method === "PUT")).toBe(false);
  });

  it("keeps a failed caption save dirty", async () => {
    projectPhotos = [photos[0]];
    const onDirtyChange = vi.fn();
    fetch.mockImplementation(async (url, options = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1/photos/photo-1" && options.method === "PUT") {
        return response({ error: "Caption save unavailable" }, 503);
      }
      return response(fixtureFor(url, options));
    });
    renderDetail(onDirtyChange);

    fireEvent.click(await screen.findByRole("button", { name: "Edit caption" }));
    fireEvent.change(screen.getByPlaceholderText("Photo caption"), { target: { value: "Unsaved caption" } });
    fireEvent.click(screen.getByRole("button", { name: "Save caption" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      "/api/admin/projects/project-1/photos/photo-1",
      expect.objectContaining({ method: "PUT" }),
    ));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save caption" })).not.toBeDisabled());
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  });

  it("clears only the removed photo's dirty contribution on unmount", async () => {
    const onDirtyChange = vi.fn();
    const view = render(<PhotoThumb
      photo={photos[0]}
      projectId="project-1"
      onDelete={vi.fn()}
      onCaptionSaved={vi.fn()}
      onDirtyChange={onDirtyChange}
    />);

    fireEvent.click(await screen.findByRole("button", { name: "Edit caption" }));
    fireEvent.change(screen.getByPlaceholderText("Photo caption"), { target: { value: "Removed draft" } });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith("photo-1", true));
    view.unmount();
    expect(onDirtyChange).toHaveBeenLastCalledWith("photo-1", false);
  });
});

// Operations audit OP-05: a deep link opens its report by id even when the
// capped directory lists do not hold it, and a missing one says so.
describe("Reports deep link outside the loaded lists", () => {
  function listWithout(detailFixture) {
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path.startsWith("/admin/projects?")) return response({ projects: [] });
      return detailFixture(path, url, options);
    }));
  }

  it("opens a report the lists did not return", async () => {
    listWithout((_path, url, options) => response(fixtureFor(url, options)));
    mount();
    expect(await screen.findByLabelText("Report title")).toHaveValue("Synthetic inspection");
    expect(fetch).toHaveBeenCalledWith("/api/admin/projects/project-1", expect.anything());
    expect(screen.getByText("No reports yet.")).toBeInTheDocument();
  });

  it("says the report is not found instead of showing only the list", async () => {
    listWithout((path, url, options) => (path.startsWith("/admin/projects/missing-1")
      ? response({ error: "Project not found" }, 404)
      : response(fixtureFor(url, options))));
    mount("/admin/projects?projectId=missing-1");
    expect(await screen.findByText("Project not found")).toBeInTheDocument();
  });

  it("keeps a way back to the list on a phone when the deep-linked report is missing", async () => {
    viewport.mobile = true;
    try {
      listWithout((path, url, options) => (path.startsWith("/admin/projects/missing-1")
        ? response({ error: "Project not found" }, 404)
        : response(fixtureFor(url, options))));
      mount("/admin/projects?projectId=missing-1");
      expect(await screen.findByText("Project not found")).toBeInTheDocument();
      expect(screen.queryByText("No reports yet.")).not.toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      // The hidden list already holds this text: wait for it to show, not to exist.
      await waitFor(() => expect(screen.getByText("No reports yet.")).toBeVisible());
      expect(screen.queryByText("Project not found")).not.toBeInTheDocument();
    } finally {
      viewport.mobile = false;
    }
  });
});

describe("Reports list layout", () => {
  it("wraps long titles without duplicating identical type, and keeps the photo count and WDO reports in one list", async () => {
    const duplicateTypeProject = {
      ...project,
      id: "project-dup",
      project_type: "pest_inspection",
      customer_name: "Very Long Customer Name That Should Wrap Cleanly On Phones",
      title: "Pest Inspection",
      photo_count: 3,
    };
    const wdoProject = {
      ...project,
      id: "project-wdo",
      project_type: "wdo_inspection",
      customer_name: "WDO Customer",
      title: "Closing WDO Inspection",
      photo_count: 1,
    };
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path.startsWith("/admin/projects?")) return response({ projects: [duplicateTypeProject, wdoProject] });
      return response(fixtureFor(url, options));
    }));

    mount("/admin/projects");
    const row = await screen.findByRole("button", { name: /Very Long Customer Name/ });
    expect(within(row).getAllByText("Pest Inspection")).toHaveLength(1);
    expect(within(row).getByText("3 photos")).toBeInTheDocument();
    expect(within(row).getByText("Fixture technician")).toBeInTheDocument();
    expect(row.querySelector(".w-12.h-12")).toBeNull();

    const wdoRow = screen.getByRole("button", { name: /WDO Customer/ });
    expect(within(wdoRow).getByText("WDO")).toBeInTheDocument();
    expect(within(wdoRow).getByText("Closing WDO Inspection")).toBeInTheDocument();
    expect(within(wdoRow).getByText("1 photo")).toBeInTheDocument();
  });
});
