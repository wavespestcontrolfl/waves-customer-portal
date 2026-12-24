// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import PhotoAssessmentDetailSheet from "./PhotoAssessmentDetailSheet";
import { adminFetch } from "../../lib/adminFetch";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("./PhotoAssessmentsPage", () => ({ stageOf: () => ({ key: "analyzed", label: "Analyzed" }) }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const ID = "aaaaaaaa-0000-4000-8000-000000000001";
const DETAIL = `/admin/photo-assessments/lawn/${ID}`;
const ok = (data) => ({ ok: true, json: async () => data });
const detail = {
  assessment: { id: ID, type: "lawn", status: "analyzed", headline: "Lawn read", contact: { first_name: "Dana" }, can_release: true, report_url: null },
  photos: [],
  edits: {
    hidden_findings: [],
    summary: "",
    summary_max: 1000,
    findings: [{ name: "Drought stress", label: "Dry turf", names: ["Drought stress"] }],
    unreleased: false,
    edited_at: null,
  },
  customer_preview: { summary: "The lawn is thin near the driveway." },
};

it("the Report tab puts the edit controls above the customer's page, and a save reloads the detail, the preview and the list", async () => {
  const onChanged = vi.fn();
  // The save stamps edited_at, as the server does, so the reload after it carries the new stamp.
  let saved = false;
  adminFetch.mockImplementation((path) => {
    if (path === `${DETAIL}/edits`) saved = true;
    if (path !== DETAIL) return Promise.resolve(ok({ success: true }));
    return Promise.resolve(ok(saved ? { ...detail, edits: { ...detail.edits, edited_at: "2026-12-21T15:00:00.000Z" } } : detail));
  });
  render(<PhotoAssessmentDetailSheet open type="lawn" id={ID} onClose={() => {}} onChanged={onChanged} />);

  const edit = await screen.findByRole("button", { name: "Edit" });
  const firstPreview = screen.getByTitle("Customer report preview");
  expect(edit.compareDocumentPosition(firstPreview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  fireEvent.click(edit);
  const dialog = within(screen.getByRole("dialog", { name: "Edit report" }));
  await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Save" })));

  expect(adminFetch.mock.calls.filter(([path]) => path === DETAIL)).toHaveLength(2);
  expect(onChanged).toHaveBeenCalledTimes(1);
  // The preview frame is a new one, so it loads the page with the saved edits.
  const nextPreview = await screen.findByTitle("Customer report preview");
  expect(nextPreview).not.toBe(firstPreview);
  expect(screen.queryByRole("dialog", { name: "Edit report" })).not.toBeInTheDocument();
});

it("the Tech tab shows the new-sod date the assessment was given, never as the whole lawn when it is not", async () => {
  const contract = (sod) => ({ diagnosis: { findings: [] }, new_sod: sod });
  const showTech = async (sod) => {
    adminFetch.mockResolvedValue(ok({ ...detail, tech_view: { contract: contract(sod) } }));
    render(<PhotoAssessmentDetailSheet open type="lawn" id={ID} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Tech" }));
  };
  await showTech({ laid_on: "2026-12-01", covers: "part", area: "front yard" });
  expect(await screen.findByText("Dec 1, 2026 (front yard only)")).toBeInTheDocument();
  cleanup();
  await showTech({ laid_on: "2026-12-01", covers: null, area: null });
  expect(await screen.findByText("Dec 1, 2026")).toBeInTheDocument();
  cleanup();
  await showTech(undefined);
  expect(await screen.findByText(/No defensible findings/)).toBeInTheDocument();
  expect(screen.queryByText("Sod laid on")).not.toBeInTheDocument();
});
