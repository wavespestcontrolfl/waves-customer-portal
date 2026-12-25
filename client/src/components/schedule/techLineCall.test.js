// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../admin/showAdminDialog", () => ({ captureDialogSession: () => () => true, showAdminDialog: vi.fn(async () => true) }));
import { adminFetch } from "../../utils/admin-fetch";
import { showAdminDialog } from "../admin/showAdminDialog";
import { callFromTechLine } from "./techLineCall";

const visit = { id: "visit-1" };
const line = { line: { formatted: "(555) 555-0100" }, canCall: true };
beforeEach(() => { vi.clearAllMocks(); showAdminDialog.mockResolvedValue(true); });

it("calls through the technician's Waves line and never dials from the phone", async () => {
  adminFetch.mockResolvedValue(line);
  const dial = vi.fn();
  await callFromTechLine(visit, "+15555550101", "Avery", dial);
  expect(showAdminDialog.mock.calls[0][0]).toContain("Call Avery from (555) 555-0100?");
  expect(adminFetch).toHaveBeenLastCalledWith("/tech/line/call", { method: "POST", body: JSON.stringify({ scheduledServiceId: "visit-1" }) });
  expect(dial).not.toHaveBeenCalled();
});

it.each([["the check fails", () => adminFetch.mockRejectedValue(new Error("down"))],
  ["no cell is on file", () => adminFetch.mockResolvedValue({ ...line, canCall: false })],
  ["the technician says no", () => { adminFetch.mockResolvedValue(line); showAdminDialog.mockResolvedValue(false); }]])(
  "places no call when %s", async (_, set) => {
    set();
    const dial = vi.fn();
    await callFromTechLine(visit, "+15555550101", "Avery", dial);
    expect(adminFetch).toHaveBeenCalledTimes(1);
    expect(dial).not.toHaveBeenCalled();
  });

it("with no signal says so, and asks nothing", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValueOnce(false);
  const dial = vi.fn();
  await callFromTechLine(visit, "+15555550101", "Avery", dial);
  expect(showAdminDialog.mock.calls.map(([words]) => words)).toEqual(["No signal. The call was not started."]);
  expect(adminFetch).not.toHaveBeenCalled();
  expect(dial).not.toHaveBeenCalled();
});

it("dials from the phone only for a technician who holds no line", async () => {
  adminFetch.mockResolvedValue({ line: null });
  const dial = vi.fn();
  await callFromTechLine(visit, "+15555550101", "Avery", dial);
  expect(dial).toHaveBeenCalledWith("tel:+15555550101");
});
