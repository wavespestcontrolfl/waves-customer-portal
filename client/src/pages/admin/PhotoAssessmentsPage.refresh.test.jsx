// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import PhotoAssessmentsPage from "./PhotoAssessmentsPage";
import { adminFetch } from "../../lib/adminFetch";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../../components/dashboard/ChartsTab", () => ({ default: () => null }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("finishes the initial read even if Add Assessment opens while it is pending", async () => {
  let finishList;
  adminFetch.mockImplementation(() => new Promise((resolve) => { finishList = resolve; }));
  render(<MemoryRouter><PhotoAssessmentsPage /></MemoryRouter>);
  fireEvent.click(screen.getByRole("button", { name: "New assessment" }));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  await act(async () => finishList({ ok: true, json: async () => ({ assessments: [] }) }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
  expect(screen.getByText(/No assessments yet/)).toBeInTheDocument();
  adminFetch.mockClear();
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(adminFetch).toHaveBeenCalledTimes(1);
});

// Keep Retry and focus in one React batch to exercise the window before
// loading=true removes the automatic-refresh listener.
it.each([false, true])("clears Retry loading when a focus refresh wins (failure=%s)", async (fails) => {
  adminFetch.mockImplementation(() => Promise.resolve({ ok: false, status: 503 }));
  render(<MemoryRouter><PhotoAssessmentsPage /></MemoryRouter>);
  const retry = await screen.findByRole("button", { name: "Retry" });
  const pending = [];
  adminFetch.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
  act(() => {
    retry.click();
    window.dispatchEvent(new Event("focus"));
  });
  expect(pending).toHaveLength(2);
  await act(async () => pending[0]({ ok: true, json: async () => ({ assessments: [] }) }));
  expect(screen.getByText("Loading…")).toBeInTheDocument();
  await act(async () => pending[1](fails
    ? { ok: false, status: 502 }
    : { ok: true, json: async () => ({ assessments: [] }) }));
  expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
  if (fails) expect(screen.getByText(/^Could not load assessments\. The server had a problem\. Try again\.$/)).toBeInTheDocument();
  else expect(screen.getByText(/No assessments yet/)).toBeInTheDocument();
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(pending).toHaveLength(3);
  await act(async () => pending[2]({ ok: true, json: async () => ({ assessments: [] }) }));
});

const ok = (assessments) => ({ ok: true, json: async () => ({ assessments }) });
const row = (over) => ({ id: "a1", type: "lawn", status: "analyzed", source: "public_funnel", headline: "Needs work", contact: {}, created_at: "2026-12-20T15:00:00Z", ...over });
const mount = () => render(<MemoryRouter><PhotoAssessmentsPage /></MemoryRouter>);
const listPaths = () => adminFetch.mock.calls.map(([path]) => path);

it("a failed first load shows the red line with Retry and never an empty list", async () => {
  adminFetch.mockResolvedValue({ ok: false, status: 503 });
  mount();
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load assessments.");
  expect(screen.queryByText(/No assessments yet|No matches/)).not.toBeInTheDocument();
  adminFetch.mockResolvedValue(ok([row({ contact: { first_name: "Sample", last_name: "Person" } })]));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Sample Person")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("keeps type and status behind Filters, counts them while it is closed, and Clear brings everything back", async () => {
  adminFetch.mockResolvedValue(ok([row()]));
  mount();
  await screen.findByText("Needs work");
  expect(screen.queryByLabelText("Type")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Filters" }));
  adminFetch.mockResolvedValue(ok([]));
  fireEvent.change(screen.getByLabelText("Type"), { target: { value: "pest" } });
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "sent" } });
  expect(await screen.findByText("No matches")).toBeInTheDocument();
  expect(listPaths().at(-1)).toBe("/admin/photo-assessments?type=pest&status=sent");
  fireEvent.click(screen.getByRole("button", { name: /^Filters/ }));
  expect(screen.queryByLabelText("Type")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^Filters/ })).toHaveTextContent("2");
  adminFetch.mockResolvedValue(ok([row()]));
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(await screen.findByText("Needs work")).toBeInTheDocument();
  expect(listPaths().at(-1)).toBe("/admin/photo-assessments?type=all&status=all");
});

it("rows from the last filter never stand under a filter that failed to load, but stay when a refresh of the same list fails", async () => {
  adminFetch.mockResolvedValue(ok([row()]));
  mount();
  await screen.findByText("Needs work");
  adminFetch.mockResolvedValue({ ok: false, status: 503 });
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(screen.getByRole("alert")).toBeInTheDocument();
  expect(screen.getByText("Needs work")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Filters" }));
  await act(async () => fireEvent.change(screen.getByLabelText("Type"), { target: { value: "pest" } }));
  expect(screen.getByRole("alert")).toBeInTheDocument();
  expect(screen.queryByText("Needs work")).not.toBeInTheDocument();
  expect(screen.queryByText(/No matches|No assessments yet/)).not.toBeInTheDocument();
});

it("a row leads with who it is, and says each fact once", async () => {
  adminFetch.mockResolvedValue(ok([
    row({ id: "named", type: "pest", headline: "Ghost ants", urgency: "moderate", contact: { first_name: "Sample", last_name: "Person" } }),
    row({ id: "phone", headline: "Needs work", contact: { phone: "9415550142" } }),
    row({ id: "nobody", headline: "Looks good" }),
  ]));
  mount();
  const rows = (await screen.findByRole("list", { name: "Prospects" })).children;
  expect(rows[0]).toHaveTextContent(/^Sample PersonPest IDGhost ants · moderateDec 20, 10:00 AMTeaser only$/);
  expect(rows[1]).toHaveTextContent(/^\(941\) 555-0142LawnNeeds workDec 20/);
  expect(rows[2]).toHaveTextContent(/^Looks goodLawnDec 20/);
  expect(within(rows[0]).getByRole("button")).toBeInTheDocument();
});
