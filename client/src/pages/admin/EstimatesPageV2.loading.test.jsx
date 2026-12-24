// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EstimatesPageV2 from "./EstimatesPageV2";

// Its own feed, errors and Retry are tested in quotes/QuoteCharts.test.jsx.
vi.mock("./quotes/QuoteCharts", () => ({ EstimateResultsChart: () => null, LeadSpeedChart: () => null }));
import { forgetLastLists } from "../../lib/adminReadCache";
import {
  IntelligenceBarPageDataProvider,
  useIntelligenceBarActions,
} from "../../hooks/useIntelligenceBarPageData";

const appointmentModalState = vi.hoisted(() => ({ props: null }));
vi.mock("../../components/schedule/CreateAppointmentModal", () => ({
  default: (props) => {
    appointmentModalState.props = props;
    return <div role="dialog">Schedule appointment</div>;
  },
}));

function SavedAction() {
  const { notifyMutation } = useIntelligenceBarActions();
  return (
    <button
      onClick={() =>
        notifyMutation({
          id: "operation-a",
          domain: "estimate",
          estimate_id: active.id,
        })
      }
    >
      Saved by assistant
    </button>
  );
}

vi.mock("../../components/admin/customer360/CustomerSmsPanel", () => ({
  useCustomerSms: () => vi.fn(),
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: vi.fn(),
}));

vi.mock("../../hooks/useFeatureFlag", () => ({ useFeatureFlag: () => false }));
const active = { id: "qa-active", customerId: "qa-customer", customerName: "Synthetic Active", status: "sent", createdAt: new Date().toISOString(), monthlyTotal: 50, serviceLines: [] };
const archived = { ...active, id: "qa-archived", customerName: "Synthetic Archived", status: "declined", archivedAt: new Date().toISOString() };
let loadArchive;
let loadActive;
let mutate;
function response(body, status = 200) {
  return { ok: status === 200, status, json: async () => body, clone() { return this; } };
}
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
function mount(width) {
  window.innerWidth = width;
  return render(<MemoryRouter initialEntries={["/admin/pipeline?tab=estimates"]}><EstimatesPageV2 /></MemoryRouter>);
}
function filterMobile(name) {
  fireEvent.click(within(screen.getByRole("group", { name: "Estimate list" })).getByRole("button", { name }));
}

beforeEach(() => {
  mutate = vi.fn(async () => response({}));
  loadArchive = vi.fn(async () => response({ estimates: [archived] }));
  loadActive = vi.fn(async () => response({ estimates: [active] }));
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const u = new URL(String(url), "http://localhost");
    if (u.pathname.endsWith("/unarchive")) return mutate();
    if (u.pathname === "/api/admin/estimates") {
      if (u.searchParams.get("archived") === "only" && !u.searchParams.has("status")) return loadArchive();
      if (u.searchParams.get("sentOnly") === "1") return loadActive();
      return response({ estimates: [] });
    }
    return response({ resolved: 0, drafted: 0, sources: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("estimate filter request recovery", () => {
  it.each(["success", "failure"])("ignores a superseded desktop load's %s", async (outcome) => {
    const old = deferred();
    loadActive.mockReturnValueOnce(old.promise);
    window.innerWidth = 1440;
    render(<React.StrictMode><MemoryRouter initialEntries={["/admin/pipeline?tab=estimates"]}><EstimatesPageV2 /></MemoryRouter></React.StrictMode>);
    await screen.findByText("Synthetic Active");
    await act(async () => {
      old.resolve(outcome === "success"
        ? response({ estimates: [{ ...active, customerName: "Obsolete result" }] })
        : response({ error: "Obsolete failure" }, 503));
    });
    expect(screen.getByText("Synthetic Active")).toBeInTheDocument();
    expect(screen.queryByText(/Obsolete/)).not.toBeInTheDocument();
    expect(screen.queryByText("Failed to load estimates")).not.toBeInTheDocument();
  });

  it.each([768, 1440])("shows a failed archive request after populated results and retries at %ipx", async (width) => {
    loadArchive.mockResolvedValueOnce(response({ error: "Synthetic archive unavailable" }, 503));
    const { container } = mount(width);
    await screen.findByText("Synthetic Active");
    fireEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
    await screen.findByText("Failed to load estimates");
    expect(screen.queryByText(/^No estimates in "Archived"/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Synthetic Archived");
    expect(container.querySelector('[data-estimate-id="qa-archived"]')).toHaveTextContent("Synthetic Archived");
    expect(screen.queryByText("Failed to load estimates")).not.toBeInTheDocument();
  });

  it("can leave a persistently failed Archived filter without reloading", async () => {
    loadArchive.mockResolvedValue(response({ error: "Archive unavailable" }, 503));
    mount(1440);
    await screen.findByText("Synthetic Active");
    fireEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
    await screen.findByText("Failed to load estimates");
    fireEvent.click(screen.getByRole("button", { name: "Show all estimates" }));
    await screen.findByText("Synthetic Active");
    expect(screen.queryByText("Failed to load estimates")).not.toBeInTheDocument();
  });

  it.each([1440, 390])("refreshes the current filter after a delayed row action at %ipx", async (width) => {
    const action = deferred();
    mutate.mockReturnValueOnce(action.promise);
    mount(width);
    await screen.findByText("Synthetic Active");
    if (width === 390) filterMobile(/^Archived/);
    else fireEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
    await screen.findByText("Synthetic Archived");
    if (width === 390) fireEvent.click(screen.getByRole("button", { name: "Actions for Synthetic Archived" }));
    fireEvent.click(screen.getByText("Unarchive", { exact: true }));
    expect(mutate).toHaveBeenCalledTimes(1);
    // While archived rows show on a phone, All carries no count.
    filterMobile(/^All( \(|$)/);
    await screen.findByText("Synthetic Active");
    loadActive.mockClear();
    loadArchive.mockClear();
    await act(async () => { action.resolve(response({})); });
    await screen.findByText("Synthetic Active");
    expect(loadActive).toHaveBeenCalled();
    expect(loadArchive).not.toHaveBeenCalled();
  });

  it("keeps a successful empty archive distinct from a failure", async () => {
    loadArchive.mockResolvedValue(response({ estimates: [] }));
    mount(1440);
    await screen.findByText("Synthetic Active");
    fireEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
    await screen.findByText(/^No estimates in "Archived"/);
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it.each([375, 390])("ignores an older archive success after All finishes at %ipx", async (width) => {
    const old = deferred();
    loadArchive.mockReturnValueOnce(old.promise);
    const { container } = mount(width);
    await screen.findByText("Synthetic Active");
    filterMobile(/^Archived/);
    filterMobile(/^All /);
    await screen.findByText("Synthetic Active");
    await act(async () => { old.resolve(response({ estimates: [archived] })); });
    expect(screen.queryByText("Synthetic Archived")).not.toBeInTheDocument();
    expect(container.querySelector('[data-estimate-id="qa-active"]')).toHaveTextContent("Synthetic Active");
    expect(within(screen.getByRole("group", { name: "Estimate list" })).getByRole("button", { pressed: true })).toHaveTextContent("All (1)");
  });

  it("ignores an older failure and its loading completion while the current request is pending", async () => {
    const old = deferred();
    const current = deferred();
    loadArchive.mockReturnValueOnce(old.promise);
    mount(390);
    await screen.findByText("Synthetic Active");
    filterMobile(/^Archived/);
    loadActive.mockReturnValueOnce(current.promise);
    filterMobile(/^All /);
    await act(async () => { old.resolve(response({ error: "Obsolete archive failure" }, 503)); });
    expect(screen.getByText("Loading estimates…")).toBeInTheDocument();
    expect(screen.queryByText(/Obsolete archive failure/)).not.toBeInTheDocument();
    await act(async () => { current.resolve(response({ estimates: [active] })); });
    await screen.findByText("Synthetic Active");
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("still surfaces current mobile failures and permits retry", async () => {
    loadArchive.mockResolvedValueOnce(response({ error: "Synthetic archive unavailable" }, 503));
    mount(390);
    await screen.findByText("Synthetic Active");
    filterMobile(/^Archived/);
    await screen.findByText(/Failed to load estimates: Synthetic archive unavailable/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Synthetic Archived");
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });
});

it("offers no Schedule, Mark Won or Annual Prepay on an open plan-start quote, which only the customer accepts (codex pre-push P1)", async () => {
  const planStart = { ...active, id: "qa-plan-start", customerName: "Synthetic Plan Start", source: "plan_start", status: "viewed" };
  loadActive.mockImplementation(async () => response({ estimates: [active, planStart] }));
  mount(1440);
  const card = async (name) => (await screen.findByText(name)).closest("[data-estimate-id]");
  const open = await card("Synthetic Plan Start");
  for (const name of ["Schedule", "Won", "Annual Prepay"]) {
    expect(within(open).queryByRole("button", { name, exact: true })).not.toBeInTheDocument();
  }
  // A staff quote in the same state still offers all three.
  const staff = await card("Synthetic Active");
  for (const name of ["Schedule", "Won", "Annual Prepay"]) {
    expect(within(staff).getByRole("button", { name, exact: true })).toBeInTheDocument();
  }
});

it("offers no Edit estimate on a customer's own mint at desktop width (codex pre-push P1)", async () => {
  const staff = { ...active, token: "qa-token" };
  const restart = { ...staff, id: "qa-plan-restart", customerName: "Synthetic Plan Restart", source: "plan_restart" };
  loadActive.mockImplementation(async () => response({ estimates: [staff, restart] }));
  mount(1440);
  await screen.findByText("Synthetic Plan Restart");
  fireEvent.click(screen.getByRole("button", { name: "Actions for Synthetic Plan Restart" }));
  expect(screen.queryByText("Edit")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Actions for Synthetic Plan Restart" }));
  fireEvent.click(screen.getByRole("button", { name: "Actions for Synthetic Active" }));
  expect(screen.getByText("Edit")).toBeInTheDocument();
});

it("keeps a reopened estimate booking draft while a cancelled booking refreshes", async () => {
  const refresh = deferred();
  mount(1440);
  await screen.findByText("Synthetic Active");
  fireEvent.click(screen.getByRole("button", { name: "Schedule", exact: true }));
  await waitFor(() => expect(appointmentModalState.props).not.toBeNull());
  const firstOnChange = appointmentModalState.props.onChange;
  act(() => appointmentModalState.props.onClose());
  fireEvent.click(screen.getByRole("button", { name: "Schedule", exact: true }));
  expect(await screen.findByRole("dialog")).toBeInTheDocument();

  loadActive.mockReturnValueOnce(refresh.promise);
  act(() => firstOnChange({ id: "appointment-1" }, { background: true }));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(screen.getByText("Synthetic Active")).toBeInTheDocument();
  expect(screen.queryByText("Loading estimates…")).not.toBeInTheDocument();
  await act(async () => {
    refresh.resolve(response({
      estimates: [{ ...active, customerName: "Background estimate refresh" }],
    }));
  });
  expect(await screen.findByText("Background estimate refresh")).toBeInTheDocument();
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});

it.each(["success", "failure"])(
  "lets an overlapping foreground %s settle before a queued silent refresh failure",
  async (outcome) => {
    const foreground = deferred();
    const silent = deferred();
    mount(1440);
    await screen.findByText("Synthetic Active");
    fireEvent.click(screen.getByRole("button", { name: "Schedule", exact: true }));
    const lateRefresh = appointmentModalState.props.onChange;
    act(() => appointmentModalState.props.onClose());

    loadArchive
      .mockReturnValueOnce(foreground.promise)
      .mockReturnValueOnce(silent.promise);
    fireEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
    await screen.findByText("Loading estimates…");
    act(() => lateRefresh({}, { background: true }));
    expect(loadArchive).toHaveBeenCalledTimes(1);

    await act(async () => {
      foreground.resolve(outcome === "success"
        ? response({ estimates: [{ ...archived, customerName: "Foreground archive" }] })
        : response({ error: "Foreground unavailable" }, 503));
    });
    if (outcome === "success") await screen.findByText("Foreground archive");
    else await screen.findByText("Foreground unavailable");
    await waitFor(() => expect(loadArchive).toHaveBeenCalledTimes(2));

    await act(async () => {
      silent.resolve(response({ error: "Silent unavailable" }, 503));
    });
    if (outcome === "success") {
      expect(screen.getByText("Foreground archive")).toBeInTheDocument();
      expect(screen.queryByText(/^No estimates in "Archived"/)).not.toBeInTheDocument();
    } else {
      expect(screen.getByText("Foreground unavailable")).toBeInTheDocument();
      expect(screen.queryByText(/Silent unavailable/)).not.toBeInTheDocument();
    }
  },
);

it.each([1440, 390])(
  "refreshes the %i-wide estimate list after a persisted assistant outcome",
  async (width) => {
    window.innerWidth = width;
    render(
      <MemoryRouter initialEntries={["/admin/pipeline?tab=estimates"]}>
        <IntelligenceBarPageDataProvider>
          <SavedAction />
          <EstimatesPageV2 />
        </IntelligenceBarPageDataProvider>
      </MemoryRouter>,
    );
    await screen.findByText("Synthetic Active");
    loadActive.mockResolvedValue(
      response({
        estimates: [{ ...active, customerName: "Saved assistant revision" }],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Saved by assistant" }));
    await screen.findByText("Saved assistant revision");
    expect(screen.queryByText("Synthetic Active")).not.toBeInTheDocument();
  },
);


it("recovers a failed filter when a late booking refresh succeeds", async () => {
  mount(1440);
  await screen.findByText("Synthetic Active");
  fireEvent.click(screen.getByRole("button", { name: "Schedule", exact: true }));
  const lateRefresh = appointmentModalState.props.onChange;
  act(() => appointmentModalState.props.onClose());
  loadArchive.mockResolvedValueOnce(response({ error: "Archive unavailable" }, 503));
  fireEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
  await screen.findByText("Failed to load estimates");
  act(() => lateRefresh({}, { background: true }));
  expect(await screen.findByText("Synthetic Archived")).toBeInTheDocument();
  expect(screen.queryByText("Failed to load estimates")).not.toBeInTheDocument();
});

it("keeps Archived rows accessible when the active analytics fetch fails and hides Mark lost on repricePending rows", async () => {
  const heldFailed = { ...active, id: "qa-reprice", customerName: "Synthetic Reprice Hold", status: "send_failed", repricePending: true };
  loadActive.mockResolvedValueOnce(response({ estimates: [active, heldFailed] }));
  mount(1440);
  await screen.findByText("Synthetic Reprice Hold");
  fireEvent.click(screen.getByRole("button", { name: "Actions for Synthetic Reprice Hold" }));
  expect(screen.queryByRole("button", { name: "Lost" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Actions for Synthetic Reprice Hold" }));

  loadActive.mockResolvedValueOnce(response({ error: "Analytics unavailable" }, 503));
  fireEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
  expect(await screen.findByText("Synthetic Archived")).toBeInTheDocument();
  expect(screen.queryByText("Failed to load estimates")).not.toBeInTheDocument();
});

it.each([1440, 390])(
  "omits the retired accepted-unscheduled banner, Needs visit filter, and Second-Look UI at %ipx",
  async (width) => {
    const acceptedUnscheduled = {
      ...active,
      id: "qa-accepted-unscheduled",
      customerName: "Synthetic Accepted Row",
      status: "accepted",
      needsScheduling: true,
      annualTotal: 800,
    };
    loadActive.mockResolvedValueOnce(response({ estimates: [acceptedUnscheduled] }));
    window.innerWidth = width;
    render(
      <MemoryRouter initialEntries={["/admin/pipeline?tab=estimates&secondLook=1&filter=needs_scheduling"]}>
        <EstimatesPageV2 />
      </MemoryRouter>,
    );
    await screen.findByText("Synthetic Accepted Row");
    expect(screen.queryByTestId("accepted-unscheduled-banner")).not.toBeInTheDocument();
    expect(screen.queryByText(/accepted estimate.*need.*visit/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Needs visit/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Second-Look/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId("estimate-second-look-panel")).not.toBeInTheDocument();
  },
);

it("shows the last estimates at once, locked until the server answers", async () => {
  localStorage.setItem("waves_admin_token", "sample");
  const first = mount(390);
  expect((await screen.findByText("Synthetic Active")).closest("fieldset")).toBeEnabled();
  first.unmount();
  const pending = deferred();
  loadActive = () => pending.promise;
  mount(390);
  expect(screen.getByText("Synthetic Active").closest("fieldset")).toBeDisabled();
  await act(async () => pending.resolve(response({ estimates: [{ ...active, customerName: "Synthetic Fresh" }] })));
  expect((await screen.findByText("Synthetic Fresh")).closest("fieldset")).toBeEnabled();
  expect(screen.queryByText("Synthetic Active")).toBeNull();
  forgetLastLists();
  localStorage.removeItem("waves_admin_token");
});
