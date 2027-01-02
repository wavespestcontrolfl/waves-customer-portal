// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import EmailTemplatesPanelV2 from "./EmailTemplatesPanelV2";
import useEmailResource from "./email/useEmailResource";
import useKeptRead from "../../hooks/useKeptRead";
import { templateNavigation } from "./messageTemplateViews";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

const template = { id: "t-a", template_key: "tpl_a", name: "Template A", mode: "service", status: "active" };
const detail = { template, versions: [{ id: "v-a", version_number: 1, status: "draft", subject: "Subject A", blocks: [] }], fixtures: [] };
const answer = (data, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => data });
const never = () => new Promise(() => {});

beforeEach(() => { localStorage.setItem("waves_admin_token", "fixture-token"); });
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); _resetAdminReadCacheForTests(); });

const panel = (view = "email_templates") => (
  <MemoryRouter><EmailTemplatesPanelV2 navigation={templateNavigation("email_templates", `#tab=${view}`, () => {})} /></MemoryRouter>
);

it("opens the templates and the open email on their last copy, locked until the server answers", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url) => answer(String(url).endsWith("/tpl_a") ? detail : { templates: [template], groups: [] })));
  render(panel());
  expect(await screen.findByDisplayValue("Subject A")).toBeEnabled();
  cleanup();

  vi.stubGlobal("fetch", vi.fn(never));
  render(panel());
  expect(screen.getByRole("button", { name: "Open Template A" })).toBeDisabled();
  expect(screen.getByDisplayValue("Subject A")).toBeDisabled();
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();
  expect(screen.queryByText(/Loading/)).not.toBeInTheDocument();
});

it("locks the open email when its new read fails", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url) => answer(String(url).endsWith("/tpl_a") ? detail : { templates: [template], groups: [] })));
  render(panel());
  await screen.findByDisplayValue("Subject A");
  cleanup();
  vi.stubGlobal("fetch", vi.fn(async (url) => (String(url).endsWith("/tpl_a") ? answer({ error: "Offline" }, false) : answer({ templates: [template], groups: [] }))));
  render(panel());
  expect(await screen.findByText("The template could not load. Offline.")).toBeInTheDocument();
  expect(screen.getByDisplayValue("Subject A")).toBeDisabled();
  expect(screen.getByRole("button", { name: "Reload" })).toBeEnabled();
});

const resource = (path) => renderHook(({ at }) => useEmailResource(at, { emails: [] }, { keep: true }), { initialProps: { at: path } });

it("shows an email list's last answer at once, held until the new one is in", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => answer({ emails: ["one"] })));
  const first = resource("/api/inbox?page=1");
  expect(first.result.current[3]).toMatchObject({ held: true, empty: true });
  await act(async () => first.result.current[1]());
  expect(first.result.current[3]).toMatchObject({ held: false, empty: false });
  first.unmount();

  const again = resource("/api/inbox?page=1");
  expect(again.result.current[0]).toEqual({ emails: ["one"] });
  expect(again.result.current[3]).toMatchObject({ held: true, empty: false });
  // A change made on the last copy builds on it.
  act(() => again.result.current[2]((now) => ({ emails: [...now.emails, "two"] })));
  expect(again.result.current[0]).toEqual({ emails: ["one", "two"] });
  // Another page keeps these rows, held, until its own are in.
  again.rerender({ at: "/api/inbox?page=2" });
  expect(again.result.current[0]).toEqual({ emails: ["one", "two"] });
  expect(again.result.current[3].held).toBe(true);
  // Cleared by hand, the last copy does not come back.
  act(() => again.result.current[2](null));
  expect(again.result.current[0]).toBeNull();
});

it("lets go of whoever waits on a read that is switched off", async () => {
  const view = renderHook(({ enabled }) => useKeptRead("switched-off", never, { enabled }), { initialProps: { enabled: true } });
  const settled = vi.fn();
  act(() => { void view.result.current.reread().then(settled); });
  await act(async () => view.rerender({ enabled: false }));
  expect(settled).toHaveBeenCalled();
});

it("keeps suppressions in place and locked while another filter loads", async () => {
  const row = { id: "s-1", email: "one@example.invalid", status: "active", suppression_type: "manual" };
  let hold = false;
  vi.stubGlobal("fetch", vi.fn((url) => (hold && String(url).includes("/suppressions?") ? never()
    : Promise.resolve(answer({ templates: [], groups: [], suppressions: [row], stats: [] })))));
  render(panel("email_templates&view=suppressions"));
  const suppressions = screen.queryByRole("button", { name: "Release" }) || await screen.findByRole("button", { name: "Release" });
  expect(suppressions).toBeEnabled();
  hold = true;
  fireEvent.change(screen.getAllByRole("combobox").find((box) => box.value === "active"), { target: { value: "released" } });
  expect(screen.getByText("one@example.invalid")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Release" })).toBeDisabled();
});
