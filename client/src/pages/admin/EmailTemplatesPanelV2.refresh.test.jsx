// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import Panel from "./EmailTemplatesPanelV2";
import { messagesHash, templateNavigation } from "./messageTemplateViews";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

afterEach(_resetAdminReadCacheForTests);

// The page owns the view; this stands in for it.
function EmailTemplatesPanelV2({ navigation, ...props }) {
  const [hash, setHash] = useState("#tab=email_templates");
  const views = templateNavigation("email_templates", hash, (tab, view) => {
    navigation?.onTab?.(tab);
    if (tab === "email_templates") setHash(messagesHash(hash, tab, view));
  });
  return <MemoryRouter><Panel {...props} navigation={{ ...navigation, ...views }} /></MemoryRouter>;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("refreshes send history without hiding it, and offers Retry after a failed background read", async () => {
  let finish;
  let reads = 0;
  const message = { id: "fixture-message", subject_snapshot: "Synthetic delivery", status: "delivered" };
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (String(url).includes("send-history")) {
      reads += 1;
      if (reads === 2) return new Promise((resolve) => { finish = resolve; });
      return { ok: true, json: async () => ({ messages: [message] }) };
    }
    return { ok: true, json: async () => ({ templates: [], groups: [] }) };
  }));
  render(<EmailTemplatesPanelV2 />);
  fireEvent.click(await screen.findByRole("button", { name: "History" }));
  await screen.findByText("Synthetic delivery");
  expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(screen.getByText("Synthetic delivery")).toBeInTheDocument();
  await act(async () => finish({ ok: false, status: 503, json: async () => ({ error: "History unavailable" }) }));
  expect(await screen.findByRole("alert")).toHaveTextContent("History unavailable");
  expect(screen.getByText("Synthetic delivery")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await act(async () => {});
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(reads).toBe(3);
});

it.each([
  {
    button: "History",
    endpoint: "send-history",
    oldPayload: { messages: [{ id: "old-message", subject_snapshot: "Older history" }] },
    newPayload: { messages: [{ id: "new-message", subject_snapshot: "Newer history" }] },
    oldText: "Older history",
    newText: "Newer history",
  },
  {
    button: "Issues",
    endpoint: "/issues?",
    oldPayload: { issues: [{ id: "old-issue", reason: "Older issue" }] },
    newPayload: { issues: [{ id: "new-issue", reason: "Newer issue" }] },
    oldText: "Older issue",
    newText: "Newer issue",
  },
  {
    button: "Deliverability",
    endpoint: "/deliverability",
    oldPayload: { health: { total_messages: 111 } },
    newPayload: { health: { total_messages: 222 } },
    oldText: "111",
    newText: "222",
  },
  {
    button: "Suppressions",
    endpoint: "/suppressions?",
    oldPayload: { suppressions: [{ id: "old-suppression", email: "older@example.invalid" }] },
    newPayload: { suppressions: [{ id: "new-suppression", email: "newer@example.invalid" }] },
    oldText: "older@example.invalid",
    newText: "newer@example.invalid",
  },
])("keeps the newer $button read when an older background response resolves last", async ({ button, endpoint, oldPayload, newPayload, oldText, newText }) => {
  let finishOlder;
  let reads = 0;
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (String(url).includes(endpoint)) {
      reads += 1;
      if (reads === 1) return { ok: true, json: async () => oldPayload };
      if (reads === 2) return new Promise((resolve) => { finishOlder = resolve; });
      return { ok: true, json: async () => newPayload };
    }
    return { ok: true, json: async () => ({ templates: [], groups: [] }) };
  }));

  render(<EmailTemplatesPanelV2 />);
  fireEvent.click(await screen.findByRole("button", { name: button }));
  expect(await screen.findByText(oldText)).toBeInTheDocument();
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(reads).toBe(2));
  fireEvent.click(screen.getByRole("button", { name: "Email" }));
  fireEvent.click(screen.getByRole("button", { name: button }));
  expect(await screen.findByText(newText)).toBeInTheDocument();

  await act(async () => finishOlder({ ok: true, json: async () => oldPayload }));
  expect(screen.getByText(newText)).toBeInTheDocument();
  expect(screen.queryByText(oldText)).not.toBeInTheDocument();
});

it("offers Retry when suppressions fail to load, with no Refresh button", async () => {
  let fail = true;
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (!String(url).includes("/suppressions?")) return { ok: true, json: async () => ({ templates: [], groups: [] }) };
    if (fail) return { ok: false, status: 503, json: async () => ({ error: "List offline" }) };
    return { ok: true, json: async () => ({ suppressions: [{ id: "one", email: "one@example.invalid" }] }) };
  }));
  render(<EmailTemplatesPanelV2 />);
  fireEvent.click(await screen.findByRole("button", { name: "Suppressions" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Suppressions could not load. List offline.");
  expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("one@example.invalid")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("shows no numbers when deliverability fails to load, only the red line with Retry", async () => {
  let fail = true;
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (!String(url).includes("/deliverability")) return { ok: true, json: async () => ({ templates: [], groups: [] }) };
    if (fail) return { ok: false, status: 503, json: async () => ({ error: "Deliverability offline" }) };
    return { ok: true, json: async () => ({ health: { total_messages: 111 }, rates: { delivery_rate: 98.5 } }) };
  }));
  render(<EmailTemplatesPanelV2 />);
  fireEvent.click(await screen.findByRole("button", { name: "Deliverability" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Deliverability offline");
  for (const untrue of ["0", "0%", "Missing", "No sends in the last 30 days."]) expect(screen.queryAllByText(untrue)).toHaveLength(0);
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("98.5%")).toBeInTheDocument();
  expect(screen.getByText("111")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("discards a stale template detail response when switching templates quickly", async () => {
  let resolveFirst;
  const tplA = { id: "t-a", template_key: "tpl_a", name: "Template A", mode: "service", status: "active" };
  const tplB = { id: "t-b", template_key: "tpl_b", name: "Template B", mode: "service", status: "active" };
  vi.stubGlobal("fetch", vi.fn((url) => {
    const u = String(url);
    if (u.endsWith("/admin/email-templates")) {
      return Promise.resolve({ ok: true, json: async () => ({ templates: [tplA, tplB] }) });
    }
    if (u.endsWith("/preference-groups")) {
      return Promise.resolve({ ok: true, json: async () => ({ groups: [] }) });
    }
    if (u.endsWith("/admin/email-templates/tpl_a")) {
      return new Promise((resolve) => { resolveFirst = resolve; });
    }
    if (u.endsWith("/admin/email-templates/tpl_b")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          template: tplB,
          versions: [{ id: "v-b", version_number: 1, status: "draft", subject: "Subject B", blocks: [] }],
          fixtures: [],
        }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  }));

  render(<EmailTemplatesPanelV2 />);
  // Template A opens on its own. Click B only once A's request is out, so its answer is the late one.
  await waitFor(() => expect(resolveFirst).toBeTypeOf("function"));
  fireEvent.click(await screen.findByText("Template B"));
  expect(await screen.findByDisplayValue("Subject B")).toBeInTheDocument();

  await act(async () => resolveFirst({
    ok: true,
    json: async () => ({
      template: tplA,
      versions: [{ id: "v-a", version_number: 1, status: "draft", subject: "Subject A", blocks: [] }],
      fixtures: [],
    }),
  }));

  expect(screen.getByDisplayValue("Subject B")).toBeInTheDocument();
  expect(screen.queryByDisplayValue("Subject A")).not.toBeInTheDocument();
});

it("clears previous template settings and disables writes while switching templates or after a detail load failure", async () => {
  const tplA = { id: "t-a", template_key: "tpl_a", name: "Template A", mode: "service", status: "active" };
  const tplB = { id: "t-b", template_key: "tpl_b", name: "Template B", mode: "service", status: "active" };
  let rejectB;
  const fetchMock = vi.fn((url, opts) => {
    const u = String(url);
    if (u.endsWith("/admin/email-templates")) {
      return Promise.resolve({ ok: true, json: async () => ({ templates: [tplA, tplB] }) });
    }
    if (u.endsWith("/preference-groups")) {
      return Promise.resolve({ ok: true, json: async () => ({ groups: [] }) });
    }
    if (u.endsWith("/admin/email-templates/tpl_a") && (!opts || !opts.method || opts.method === "GET")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          template: tplA,
          versions: [{ id: "v-a", version_number: 1, status: "draft", subject: "Subject A", blocks: [] }],
          fixtures: [{ id: "f-a", name: "Fixture A", payload: { first_name: "Ada" }, is_default: true }],
        }),
      });
    }
    if (u.endsWith("/admin/email-templates/tpl_b") && (!opts || !opts.method || opts.method === "GET")) {
      return new Promise((_, reject) => { rejectB = reject; });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<EmailTemplatesPanelV2 />);
  expect(await screen.findByDisplayValue("Subject A")).toBeInTheDocument();
  const openTab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
  openTab("Settings");
  expect(screen.getByRole("button", { name: "Save settings" })).toBeEnabled();

  fireEvent.click(screen.getByText("Template B"));

  // Immediately after selecting B, A's settings and draft are cleared and write buttons are disabled.
  expect(screen.queryByDisplayValue("Subject A")).not.toBeInTheDocument();
  openTab("Settings");
  expect(screen.queryByRole("button", { name: "Save settings" })).not.toBeInTheDocument();
  openTab("Preview");
  expect(screen.getByRole("button", { name: "New draft" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Send test" })).toBeDisabled();

  await act(async () => rejectB(new Error("Detail offline")));
  expect(await screen.findByText("The template could not load. Detail offline.")).toBeInTheDocument();
  openTab("Settings");
  expect(screen.queryByRole("button", { name: "Save settings" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "New draft" })).toBeDisabled();
  expect(fetchMock.mock.calls.some(([u, o]) => String(u).includes("/tpl_b") && o?.method === "PUT")).toBe(false);
});

it("deletes only the named email template after explicit confirmation", async () => {
  const template = { id: "sample", template_key: "welcome", name: "Welcome", mode: "service", status: "draft" };
  const deleted = [];
  vi.stubGlobal("fetch", vi.fn(async (url, { method } = {}) => {
    if (method === "DELETE") deleted.push(String(url));
    return { ok: true, json: async () => ({ templates: deleted.length ? [] : [template], template, groups: [], versions: [] }) };
  }));
  render(<EmailTemplatesPanelV2 />);
  const remove = await screen.findByRole("button", { name: "Delete Welcome" });
  fireEvent.click(remove);
  expect(screen.getByRole("dialog", { name: "Confirmation" })).toHaveTextContent("Welcome");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Cancel" })); });
  expect(deleted).toEqual([]);
  fireEvent.click(remove);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Delete template" })); });
  expect(deleted).toEqual([expect.stringMatching(/\/admin\/email-templates\/welcome$/)]);
});

it("offers Retry on a template that failed to load, and reads it again", async () => {
  const template = { id: "sample", template_key: "welcome", name: "Welcome", mode: "service", status: "draft", draft_count: 1 };
  const version = { id: "v1", version_number: 1, status: "draft", subject: "Hello", blocks: [{ type: "cta", label: "Open", url_variable: "" }] };
  let fail = true;
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (!String(url).endsWith("/welcome")) return { ok: true, json: async () => ({ templates: [template], groups: [] }) };
    if (fail) return { ok: false, status: 404, json: async () => ({ error: "template not found" }) };
    return { ok: true, json: async () => ({ template, versions: [version], fixtures: [] }) };
  }));
  render(<EmailTemplatesPanelV2 />);
  expect(await screen.findByRole("alert")).toHaveTextContent("The template could not load. Template not found.");
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByDisplayValue("Hello")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  // A draft says so once on its row, and the version beside its title is only a number.
  expect(screen.queryByText("Draft waiting")).not.toBeInTheDocument();
  expect(screen.getByText("v1")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Add button" })).toBeInTheDocument();
});

it("shows suppressions in plain words, each value labelled for a phone", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url) => ({ ok: true, json: async () => (String(url).includes("/suppressions?")
    ? { suppressions: [{ id: "one", email: "one@example.invalid", suppression_type: "spam_complaint", status: "active", source: "admin_manual" }], stats: [{ group_key: "service_operational", suppression_type: "bounce", count: 3 }] }
    : { templates: [], groups: [{ key: "service_operational", name: "Service notices" }] }) })));
  render(<EmailTemplatesPanelV2 />);
  fireEvent.click(await screen.findByRole("button", { name: "Suppressions" }));
  const row = (await screen.findByText("one@example.invalid")).closest("tr");
  expect(within(row).getByText("Spam complaint")).toHaveAttribute("data-label", "Type");
  expect(within(row).getByText("Admin manual")).toHaveAttribute("data-label", "Source");
  expect(screen.getByText("Service notices, bounce: 3")).toBeInTheDocument();
});
