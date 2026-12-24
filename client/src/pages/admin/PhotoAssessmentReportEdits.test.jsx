// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReportEdits } from "./PhotoAssessmentReportEdits";
import { adminFetch } from "../../lib/adminFetch";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const ID = "aaaaaaaa-0000-4000-8000-000000000001";
const ok = (data = { success: true }) => ({ ok: true, json: async () => data });
const refusal = (status, error) => ({ ok: false, status, json: async () => ({ error }) });
const REPORT_URL = "https://portal.example.invalid/lawn-report/token";
const ON_REPORT = "The lawn is thin near the driveway.";

// The detail route's `edits` for each type. A finding's stored name is not
// the label the customer reads, so a test can tell which one is posted.
const lawnEdits = (over = {}) => ({
  hidden_findings: [],
  summary: "",
  summary_max: 1000,
  findings: [
    { name: "Southern chinch bug activity", label: "Chinch bug damage", names: ["Southern chinch bug activity"] },
    { name: "Drought stress", label: "Dry turf", names: ["Drought stress"] },
  ],
  unreleased: false,
  edited_at: null,
  ...over,
});
const pestEdits = (over = {}) => ({
  species_slug: null,
  options: [{ slug: "german-cockroach", label: "German cockroach" }, { slug: "ghost-ant", label: "Ghost ant" }],
  unreleased: false,
  edited_at: null,
  ...over,
});

function show({ type = "lawn", edits = lawnEdits(), assessment = {}, summary = ON_REPORT } = {}) {
  const onChanged = vi.fn();
  adminFetch.mockResolvedValue(ok());
  const data = { assessment: { id: ID, can_release: true, report_url: null, ...assessment }, edits, customer_preview: { summary } };
  const view = render(<ReportEdits type={type} data={data} onChanged={onChanged} />);
  return { onChanged, view };
}
function openForm() {
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  return within(screen.getByRole("dialog", { name: "Edit report" }));
}
const save = (dialog) => act(async () => fireEvent.click(dialog.getByRole("button", { name: "Save" })));
const posts = (type, route) => adminFetch.mock.calls.filter(([path]) => path === `/admin/photo-assessments/${type}/${ID}/${route}`).map(([, options]) => options);

describe("lawn report", () => {
  it("opens with every finding shown under its customer label and the summary on the report", () => {
    show();
    const dialog = openForm();
    expect(dialog.getByRole("checkbox", { name: "Chinch bug damage" })).toBeChecked();
    expect(dialog.getByRole("checkbox", { name: "Dry turf" })).toBeChecked();
    expect(dialog.getByLabelText("Summary")).toHaveValue(ON_REPORT);
    expect(dialog.getByText(/^35 of 1000 characters\./)).toBeInTheDocument();
  });

  it("hiding a finding posts its stored name, and the report's own summary is not stored as staff wording", async () => {
    const { onChanged } = show();
    const dialog = openForm();
    fireEvent.click(dialog.getByRole("checkbox", { name: "Chinch bug damage" }));
    await save(dialog);

    expect(posts("lawn", "edits")).toEqual([{ method: "POST", body: { hidden_findings: ["Southern chinch bug activity"], summary: "" } }]);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("one box stands for every finding that reads the same: hiding it hides them all, showing it shows them all", async () => {
    const findings = [{ name: "Turf color stress", label: "color stress", names: ["Turf color stress", "Yellowing turf"] }];
    show({ edits: lawnEdits({ findings, hidden_findings: ["Yellowing turf"] }) });
    const dialog = openForm();
    // Only one of the two is hidden, so the line is still on the report.
    const box = dialog.getByRole("checkbox", { name: "color stress" });
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    expect(box).toBeChecked();
    fireEvent.click(box);
    await save(dialog);
    expect(posts("lawn", "edits")[0].body.hidden_findings).toEqual(["Turf color stress", "Yellowing turf"]);
  });

  it("a reworded summary posts the new wording", async () => {
    show();
    const dialog = openForm();
    fireEvent.change(dialog.getByLabelText("Summary"), { target: { value: "  The turf is thin by the driveway. We will treat it.  " } });
    await save(dialog);
    expect(posts("lawn", "edits")[0].body).toEqual({ hidden_findings: [], summary: "The turf is thin by the driveway. We will treat it." });
  });

  it("staff wording on file opens in the box and is kept by a save that does not touch it", async () => {
    // The page shows staff wording as the summary; it must not read as "unchanged".
    show({ edits: lawnEdits({ summary: "We found thin turf." }), summary: "We found thin turf." });
    const dialog = openForm();
    expect(dialog.getByLabelText("Summary")).toHaveValue("We found thin turf.");
    await save(dialog);
    expect(posts("lawn", "edits")[0].body.summary).toBe("We found thin turf.");
  });

  it("clearing the box posts a blank summary, which puts the report's own summary back", async () => {
    show({ edits: lawnEdits({ summary: "We found thin turf." }), summary: "We found thin turf." });
    const dialog = openForm();
    fireEvent.change(dialog.getByLabelText("Summary"), { target: { value: "" } });
    await save(dialog);
    expect(posts("lawn", "edits")[0].body.summary).toBe("");
  });

  it("a finding hidden earlier opens unchecked, and checking it shows it again", async () => {
    show({ edits: lawnEdits({ hidden_findings: ["Drought stress"] }) });
    const dialog = openForm();
    expect(dialog.getByRole("checkbox", { name: "Dry turf" })).not.toBeChecked();
    fireEvent.click(dialog.getByRole("checkbox", { name: "Dry turf" }));
    await save(dialog);
    expect(posts("lawn", "edits")[0].body.hidden_findings).toEqual([]);
  });

  it("a refusal from the server is shown, the form keeps its edits, and nothing reloads", async () => {
    const { onChanged } = show();
    adminFetch.mockResolvedValueOnce(refusal(400, "Hiding every finding leaves nothing to report. Send the estimate on its own instead."));
    const dialog = openForm();
    fireEvent.click(dialog.getByRole("checkbox", { name: "Chinch bug damage" }));
    fireEvent.click(dialog.getByRole("checkbox", { name: "Dry turf" }));
    await save(dialog);

    expect(dialog.getByRole("alert")).toHaveTextContent("Hiding every finding leaves nothing to report. Send the estimate on its own instead.");
    expect(dialog.getByRole("checkbox", { name: "Chinch bug damage" })).not.toBeChecked();
    expect(onChanged).not.toHaveBeenCalled();

    // The form is usable again: fix the edit and save.
    fireEvent.click(dialog.getByRole("checkbox", { name: "Dry turf" }));
    await save(dialog);
    expect(posts("lawn", "edits")).toHaveLength(2);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("a second click while the save is in flight posts once, and the fields are locked", async () => {
    show();
    let finish;
    adminFetch.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const dialog = openForm();
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(dialog.getByLabelText("Summary")).toBeDisabled();
    expect(dialog.getByRole("checkbox", { name: "Dry turf" })).toBeDisabled();
    await act(async () => finish(ok()));
    expect(posts("lawn", "edits")).toHaveLength(1);
  });
});

describe("pest report", () => {
  it("offers the pest library after the ID from the photos, and posts the pick", async () => {
    show({ type: "pest", edits: pestEdits() });
    const dialog = openForm();
    const select = dialog.getByLabelText("Pest on the report");
    expect(select).toHaveValue("");
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual(["ID from the photos", "German cockroach", "Ghost ant"]);
    fireEvent.change(select, { target: { value: "ghost-ant" } });
    await save(dialog);
    expect(posts("pest", "edits")).toEqual([{ method: "POST", body: { species_slug: "ghost-ant" } }]);
  });

  it("a corrected ID opens selected, and going back to the ID from the photos posts a blank pick", async () => {
    show({ type: "pest", edits: pestEdits({ species_slug: "german-cockroach" }) });
    const dialog = openForm();
    const select = dialog.getByLabelText("Pest on the report");
    expect(select).toHaveValue("german-cockroach");
    fireEvent.change(select, { target: { value: "" } });
    await save(dialog);
    expect(posts("pest", "edits")[0].body).toEqual({ species_slug: "" });
  });
});

describe("what the customer's link shows", () => {
  const BEHIND = "The customer's link still shows the report as last sent.";

  it("a link behind the saved edits says so, and Update link releases them and sends nothing", async () => {
    const { onChanged } = show({ edits: lawnEdits({ unreleased: true }), assessment: { report_url: REPORT_URL } });
    expect(screen.getByRole("status")).toHaveTextContent(BEHIND);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update link" })));

    // The one request is the link release: no send-report, and no body.
    expect(adminFetch.mock.calls).toEqual([[`/admin/photo-assessments/lawn/${ID}/generate-link`, { method: "POST", body: undefined }]]);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("with no link out yet there is nothing to update", () => {
    show({ edits: lawnEdits({ unreleased: true }) });
    expect(screen.queryByText(BEHIND)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update link" })).not.toBeInTheDocument();
  });

  it("a link that already carries the edits shows no warning", () => {
    show({ assessment: { report_url: REPORT_URL } });
    expect(screen.queryByText(BEHIND)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update link" })).not.toBeInTheDocument();
  });

  it("an Update link the server refuses shows the reason and reloads nothing", async () => {
    const { onChanged } = show({ edits: lawnEdits({ unreleased: true }), assessment: { report_url: REPORT_URL } });
    adminFetch.mockResolvedValueOnce(refusal(409, "Cannot generate a report link for a archived assessment"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update link" })));
    expect(screen.getByRole("alert")).toHaveTextContent("Cannot generate a report link for a archived assessment");
    expect(onChanged).not.toHaveBeenCalled();
  });
});

describe("a report that cannot be edited", () => {
  it("shows no controls for a type with no customer report", () => {
    const { view } = show({ type: "tree_shrub", edits: null });
    expect(view.container).toBeEmptyDOMElement();
  });

  it("shows no controls while the report cannot be released", () => {
    const { view } = show({ assessment: { can_release: false } });
    expect(view.container).toBeEmptyDOMElement();
  });
});
