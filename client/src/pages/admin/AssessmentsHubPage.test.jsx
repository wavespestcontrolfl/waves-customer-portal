// @vitest-environment jsdom
// Usage-beacon contract for the Assessments hub (Codex #2961 r14): an
// invalid ?tab= deep link renders the Lead Magnets fallback WITHOUT
// rewriting the URL, so the page must authoritatively report the tab it
// actually rendered — never the raw query value.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Lead Magnets tab hands its "Add Assessment" button up to the hub
// header (same spot as Schedule's Add Appointment), so exercise that wiring.
const mockAddAssessment = vi.fn();
vi.mock("./PhotoAssessmentsPage", () => ({
  stageOf: () => ({ key: "analyzed", label: "Analyzed" }),
  default: ({ embedded, onSecondaryNav }) => {
    React.useEffect(() => {
      if (!embedded || !onSecondaryNav) return undefined;
      onSecondaryNav({
        actions: [
          {
            key: "new-assessment",
            label: "Add Assessment",
            onClick: mockAddAssessment,
          },
        ],
      });
      return () => onSecondaryNav(null);
    }, [embedded, onSecondaryNav]);
    return <div>Lead magnets workspace</div>;
  },
}));
vi.mock("./LawnAssessmentPanel", () => ({
  default: () => <div>Field workspace</div>,
}));
vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../../lib/adminUsage", () => ({
  trackAdminPageView: vi.fn(),
}));

import AssessmentsHubPage from "./AssessmentsHubPage";
import { trackAdminPageView } from "../../lib/adminUsage";
import { adminFetch } from "../../lib/adminFetch";

afterEach(cleanup);
beforeEach(() => {
  trackAdminPageView.mockClear();
  localStorage.clear();
});

function renderHub(entry = "/admin/lawn-assessments") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route
          path="/admin/lawn-assessments"
          element={<AssessmentsHubPage />}
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe("AssessmentsHubPage usage reporting", () => {
  it("reports the rendered fallback for an invalid ?tab=, never the raw value", () => {
    const view = renderHub("/admin/lawn-assessments?tab=typo");

    expect(screen.getByText("Lead magnets workspace")).toBeInTheDocument();
    expect(
      view.container.querySelector('[data-ui-density="comfortable"]'),
    ).toBeInTheDocument();
    expect(trackAdminPageView).toHaveBeenCalledWith({
      pathname: "/admin/lawn-assessments",
      search: "?tab=funnel",
      authoritative: true,
    });
    expect(trackAdminPageView).not.toHaveBeenCalledWith(
      expect.objectContaining({ search: "?tab=typo" }),
    );
  });

  it("reports a valid deep-linked tab as rendered", async () => {
    renderHub("/admin/lawn-assessments?tab=field");

    expect(await screen.findByText("Field workspace")).toBeInTheDocument();
    expect(trackAdminPageView).toHaveBeenCalledWith({
      pathname: "/admin/lawn-assessments",
      search: "?tab=field",
      authoritative: true,
    });
  });

  it("records a header switch once and ignores active re-clicks", async () => {
    renderHub();
    expect(trackAdminPageView).toHaveBeenCalledWith(
      expect.objectContaining({ search: "?tab=funnel" }),
    );
    trackAdminPageView.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Lawn" }));
    expect(await screen.findByText("Field workspace")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Lawn" }));

    expect(trackAdminPageView).toHaveBeenCalledTimes(1);
    expect(trackAdminPageView).toHaveBeenCalledWith({
      pathname: "/admin/lawn-assessments",
      search: "?tab=field",
      authoritative: true,
    });
  });

  it("puts Add Assessment on the hub header for Lead Magnets and drops it on Field", async () => {
    renderHub();

    const add = screen.getByRole("button", { name: "Add Assessment" });
    // Header actions share the title row across command presentations.
    expect(add.closest(".ui-command-heading")).toContainElement(
      screen.getByRole("heading", { level: 1, name: "Documents" }),
    );
    fireEvent.click(add);
    expect(mockAddAssessment).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Lawn" }));
    expect(await screen.findByText("Field workspace")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Add Assessment" }),
    ).not.toBeInTheDocument();
  });
});

// Lead Magnets reads requireAdmin endpoints, so a signed-in non-admin gets the
// Field tab only (tech portal gaps audit, fix 1).
describe("AssessmentsHubPage tabs by staff role", () => {
  const signIn = (role) =>
    localStorage.setItem("waves_admin_user", JSON.stringify({ role }));

  it.each(["technician", "csr"])(
    "opens Field with no Leads tab for a %s on the bare menu link",
    async (role) => {
      signIn(role);
      renderHub();

      expect(await screen.findByText("Field workspace")).toBeInTheDocument();
      expect(
        screen.queryByText("Lead magnets workspace"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Prospects" }),
      ).not.toBeInTheDocument();
      expect(trackAdminPageView).toHaveBeenCalledWith({
        pathname: "/admin/lawn-assessments",
        search: "?tab=field",
        authoritative: true,
      });
    },
  );

  it("keeps a technician on Field when a link asks for Leads", async () => {
    signIn("technician");
    renderHub("/admin/lawn-assessments?tab=funnel");

    expect(await screen.findByText("Field workspace")).toBeInTheDocument();
    expect(screen.queryByText("Lead magnets workspace")).not.toBeInTheDocument();
  });

  it("opens one assessment for a technician to read and send to the contact on file, and closes back to Field", async () => {
    signIn("technician");
    adminFetch.mockResolvedValue({ ok: true, json: async () => ({
      assessment: { id: "a1", status: "analyzed", headline: "Chinch bug damage", can_release: true, report_url: "https://example.test/r", contact: { first_name: "Pat", email: "pat@example.test" } },
      photos: [], tech_view: null, edits: null, sent: true, channels: { email: { sent: true } }, reportUrl: "https://example.test/r",
    }) });
    renderHub("/admin/lawn-assessments?open=lawn:a1");

    expect(await screen.findByText("Chinch bug damage")).toBeInTheDocument();
    expect(adminFetch).toHaveBeenCalledWith("/admin/photo-assessments/lawn/a1");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const dialog = within(screen.getByRole("dialog", { name: "Send report to customer" }));
    expect(dialog.getByLabelText("Recipient email")).toHaveValue("pat@example.test");
    expect(dialog.getByLabelText("Recipient email")).toHaveAttribute("readonly");
    fireEvent.click(dialog.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith("/admin/photo-assessments/lawn/a1/send-report", { method: "POST", body: { email: "pat@example.test" } }));
    fireEvent.click(await dialog.findByRole("button", { name: "Done" }));
    for (const name of ["Copy", "Get link", "Link…", "Edit"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByText("Chinch bug damage")).not.toBeInTheDocument());
    expect(screen.getByText("Field workspace")).toBeInTheDocument();
  });

  it("keeps Leads as the default with both tabs for an admin", () => {
    signIn("admin");
    renderHub();

    expect(screen.getByText("Lead magnets workspace")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Prospects" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Lawn" })).toBeInTheDocument();
  });
});

