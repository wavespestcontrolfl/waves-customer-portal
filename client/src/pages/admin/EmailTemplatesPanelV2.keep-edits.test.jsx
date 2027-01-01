// @vitest-environment jsdom
// Mail templates: a reload after a save, a preview or a link must not replace what
// staff typed. Synthetic templates only; every request is answered here.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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

const template = (letter, over = {}) => ({ id: `t-${letter}`, template_key: `tpl_${letter}`, name: `Template ${letter.toUpperCase()}`, mode: "service", status: "active", allowed_variables: [], ...over });
const templates = [template("a"), template("b"), template("m", { mode: "marketing", description: "Spring lawn offer" })];
const blocks = [{ type: "list", items: ["First example point", "Second example point"] }];
let versionStatus;
let samples;
let requests;
let hold; // an answer that waits, by request

beforeEach(() => {
  versionStatus = "draft";
  samples = null;
  requests = [];
  hold = {};
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const path = String(url).replace(/^.*\/admin\/email-templates/, "");
    requests.push(`${options.method || "GET"} ${path}`);
    await hold[requests.at(-1)];
    const answer = () => {
      if (path === "") return { templates };
      if (path.startsWith("/preference-groups")) return { groups: [] };
      if (path.startsWith("/issues")) return { issues: [{ id: "issue-1", reason: "Example issue", template_key: "tpl_m", metadata: { template_key: "tpl_m" } }] };
      if (path.startsWith("/suppressions")) return { suppressions: [], stats: [] };
      if (path.endsWith("/preview")) return { html: "<p>Example</p>", missingPayload: [] };
      if (path.startsWith("/versions/")) return { version: {} };
      const letter = path.slice(-1);
      return {
        template: templates.find((t) => t.template_key === `tpl_${letter}`),
        versions: [
          { id: `v-${letter}`, version_number: 2, status: versionStatus, subject: `Subject ${letter.toUpperCase()}`, blocks },
          { id: `v-${letter}-old`, version_number: 1, status: "archived", subject: "Older subject", blocks },
        ],
        fixtures: samples || [{ id: `f-${letter}`, name: "Example data", payload: { first_name: "Pat" }, is_default: true }],
      };
    };
    return { ok: true, status: 200, json: async () => answer() };
  }));
});
afterEach(() => { cleanup(); window.location.hash = ""; vi.unstubAllGlobals(); });

const openTab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const previewData = () => screen.getByDisplayValue(/first_name/);

it("keeps the typed preview data after Preview", async () => {
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  openTab("Preview");
  fireEvent.change(previewData(), { target: { value: '{ "first_name": "Sam" }' } });
  fireEvent.click(screen.getByRole("button", { name: /^Preview/ }));
  await waitFor(() => expect(requests).toContain("POST /versions/v-a/preview"));
  await waitFor(() => expect(previewData()).toHaveValue('{ "first_name": "Sam" }'));
});

it("keeps the words typed while a draft save runs", async () => {
  let finish;
  hold["PUT /versions/v-a"] = new Promise((resolve) => { finish = resolve; });
  render(<EmailTemplatesPanelV2 />);
  fireEvent.change(await screen.findByDisplayValue("Subject A"), { target: { value: "Saved words" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(requests).toContain("PUT /versions/v-a"));
  fireEvent.change(screen.getByDisplayValue("Saved words"), { target: { value: "Saved words and more" } });
  await act(async () => finish());
  await waitFor(() => expect(requests.filter((r) => r === "GET /tpl_a")).toHaveLength(2));
  expect(await screen.findByDisplayValue("Saved words and more")).toBeInTheDocument();
});

it("keeps unsaved draft text when the template settings are saved", async () => {
  render(<EmailTemplatesPanelV2 />);
  fireEvent.change(await screen.findByDisplayValue("Subject A"), { target: { value: "Subject typed but not saved" } });
  openTab("Settings");
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  expect(await screen.findByText("Template settings saved")).toBeInTheDocument();
  openTab(/^Write/);
  expect(screen.getByDisplayValue("Subject typed but not saved")).toBeInTheDocument();
});

it("opens a linked template once, and a later reload keeps the one staff chose", async () => {
  window.location.hash = "#tab=email_templates&key=tpl_b";
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject B");
  fireEvent.click(screen.getByText("Template A"));
  await screen.findByDisplayValue("Subject A");
  openTab("Settings");
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  expect(await screen.findByText("Template settings saved")).toBeInTheDocument();
  openTab("Write");
  expect(screen.getByDisplayValue("Subject A")).toBeInTheDocument();
});

it("opens the template of a second link while the panel stays on screen", async () => {
  window.location.hash = "#tab=email_templates&key=tpl_b";
  const view = render(<EmailTemplatesPanelV2 routeHash={window.location.hash} />);
  await screen.findByDisplayValue("Subject B");
  window.location.hash = "#tab=email_templates&key=tpl_a";
  view.rerender(<EmailTemplatesPanelV2 routeHash={window.location.hash} />);
  expect(await screen.findByDisplayValue("Subject A")).toBeInTheDocument();
});

it("scrolls only to the last of two quick links, and leaves no timer behind when it closes", async () => {
  const view = render(<EmailTemplatesPanelV2 />);
  const follow = (key) => {
    window.location.hash = `#tab=email_templates&key=${key}`;
    view.rerender(<EmailTemplatesPanelV2 routeHash={window.location.hash} />);
  };
  await screen.findByDisplayValue("Subject A");
  vi.useFakeTimers();
  try {
    follow("tpl_b");
    follow("tpl_a");
    vi.advanceTimersByTime(80);
    const rows = Element.prototype.scrollIntoView.mock.contexts.map((row) => row.id).filter((id) => id.startsWith("email-template-row-"));
    expect(rows).toEqual(["email-template-row-tpl_a"]);
    follow("tpl_b");
    const waiting = vi.getTimerCount();
    view.unmount();
    expect(vi.getTimerCount()).toBe(waiting - 1);
  } finally {
    vi.useRealTimers();
  }
});

it("shows the list items of a version that cannot be edited", async () => {
  versionStatus = "active";
  render(<EmailTemplatesPanelV2 />);
  expect(await screen.findByText(/First example point/)).toHaveTextContent("Second example point");
});

it("scrolls the view row back to Email when an Issues link opens a template", async () => {
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  const row = screen.getByRole("navigation", { name: "Template views" });
  // The views are plain section words, not yellow action buttons.
  expect(row).toHaveClass("ui-workspace-subnav");
  expect(within(row).getByRole("button", { name: "Issues" })).toHaveClass("ui-workspace-nav-action");
  expect(within(row).getByRole("button", { name: "Issues" })).not.toHaveClass("ui-btn-primary");
  fireEvent.click(within(row).getByRole("button", { name: "Issues" }));
  expect(within(row).getByRole("button", { name: "Issues" })).toHaveAttribute("aria-current", "page");
  // A phone-width row swiped to its far end: Email sits left of the part in view.
  Object.defineProperty(row, "scrollWidth", { configurable: true, value: 600 });
  Object.defineProperty(row, "clientWidth", { configurable: true, value: 300 });
  row.scrollLeft = 300;
  row.getBoundingClientRect = () => ({ left: 0, right: 300 });
  within(row).getByRole("button", { name: "Email" }).getBoundingClientRect = () => ({ left: -300, right: -200 });
  fireEvent.click(await screen.findByRole("button", { name: "Template M" }));
  await waitFor(() => expect(within(row).getByRole("button", { name: "Email" })).toHaveAttribute("aria-current", "page"));
  expect(row.scrollLeft).toBe(0);
});

const question = () => within(screen.getByRole("dialog", { name: "Confirmation" }));
async function typeSubject() {
  fireEvent.change(await screen.findByDisplayValue("Subject A"), { target: { value: "Typed, not saved" } });
}

it("asks before another template replaces unsaved text, and Cancel keeps it", async () => {
  render(<EmailTemplatesPanelV2 />);
  await typeSubject();
  fireEvent.click(screen.getByText("Template B"));
  await act(async () => { fireEvent.click(question().getByRole("button", { name: "Cancel" })); });
  expect(screen.getByDisplayValue("Typed, not saved")).toBeInTheDocument();
  expect(requests).not.toContain("GET /tpl_b");
  fireEvent.click(screen.getByText("Template B"));
  await act(async () => { fireEvent.click(question().getByRole("button", { name: "Discard changes" })); });
  expect(await screen.findByDisplayValue("Subject B")).toBeInTheDocument();
});

it("asks before a link or another Messages section replaces unsaved text", async () => {
  const onSectionChange = vi.fn();
  const navigation = { title: "Messages", sections: [{ key: "sms", label: "SMS" }], onSectionChange };
  const view = render(<EmailTemplatesPanelV2 navigation={navigation} />);
  await typeSubject();
  fireEvent.click(screen.getByRole("button", { name: "SMS" }));
  await act(async () => { fireEvent.click(question().getByRole("button", { name: "Cancel" })); });
  expect(onSectionChange).not.toHaveBeenCalled();
  window.location.hash = "#tab=email_templates&key=tpl_b";
  view.rerender(<EmailTemplatesPanelV2 navigation={navigation} routeHash={window.location.hash} />);
  await act(async () => { fireEvent.click(question().getByRole("button", { name: "Cancel" })); });
  expect(screen.getByDisplayValue("Typed, not saved")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "SMS" }));
  await act(async () => { fireEvent.click(question().getByRole("button", { name: "Discard changes" })); });
  expect(onSectionChange).toHaveBeenCalledWith("sms");
});

it("asks before Text or Automations replaces unsaved text, but not before the other email views", async () => {
  const onTab = vi.fn();
  render(<EmailTemplatesPanelV2 navigation={{ onTab }} />);
  await typeSubject();
  const views = within(screen.getByRole("navigation", { name: "Template views" }));
  fireEvent.click(views.getByRole("button", { name: "Issues" }));
  expect(await screen.findByText("Example issue")).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  fireEvent.click(views.getByRole("button", { name: "Email" }));
  expect(screen.getByDisplayValue("Typed, not saved")).toBeInTheDocument();
  for (const [name, tab] of [["Text", "templates"], ["Automations", "events"]]) {
    onTab.mockClear();
    fireEvent.click(views.getByRole("button", { name }));
    await act(async () => { fireEvent.click(question().getByRole("button", { name: "Cancel" })); });
    expect(onTab).not.toHaveBeenCalled();
    fireEvent.click(views.getByRole("button", { name }));
    await act(async () => { fireEvent.click(question().getByRole("button", { name: "Discard changes" })); });
    expect(onTab).toHaveBeenCalledWith(tab);
  }
});

it("switches without asking when nothing is unsaved", async () => {
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  fireEvent.click(screen.getByText("Template B"));
  expect(await screen.findByDisplayValue("Subject B")).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("keeps unsaved settings when the draft is saved", async () => {
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  openTab("Settings");
  fireEvent.change(screen.getByDisplayValue("Template A"), { target: { value: "Renamed, not saved" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Draft saved")).toBeInTheDocument();
  expect(screen.getByDisplayValue("Renamed, not saved")).toBeInTheDocument();
});

it("asks before another version replaces unsaved text, then opens the one chosen", async () => {
  render(<EmailTemplatesPanelV2 />);
  await typeSubject();
  const picker = screen.getByDisplayValue(/^v2/);
  fireEvent.change(picker, { target: { value: "v-a-old" } });
  await act(async () => { fireEvent.click(question().getByRole("button", { name: "Discard changes" })); });
  expect(picker).toHaveValue("v-a-old");
  expect(screen.getByDisplayValue("Older subject")).toBeInTheDocument();
});

it("finds a template of either kind by its words, and says when none matches", async () => {
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  const search = screen.getByRole("searchbox", { name: "Search email templates" });
  expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(3);
  fireEvent.change(search, { target: { value: "marketing spring" } });
  expect(screen.getAllByRole("button", { name: /^Open / }).map((b) => b.getAttribute("aria-label"))).toEqual(["Open Template M"]);
  // Searching keeps the open template.
  expect(screen.getByDisplayValue("Subject A")).toBeInTheDocument();
  fireEvent.change(search, { target: { value: "nothing like this" } });
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(3);
});

it("goes back to the list on a phone and opens the same template again without asking", async () => {
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  fireEvent.click(screen.getByRole("button", { name: "Open Template B" }));
  fireEvent.change(await screen.findByDisplayValue("Subject B"), { target: { value: "Typed, not saved" } });
  const list = screen.getByRole("searchbox", { name: "Search email templates" }).closest(".xl\\:sticky");
  expect(list).toHaveClass("max-xl:hidden");
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(list).not.toHaveClass("max-xl:hidden");
  fireEvent.click(screen.getByRole("button", { name: "Open Template B" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByDisplayValue("Typed, not saved")).toBeInTheDocument();
});

it("leaves no timer behind when the panel closes right after Back", async () => {
  const { unmount } = render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  fireEvent.click(screen.getByRole("button", { name: "Open Template B" }));
  await screen.findByDisplayValue("Subject B");
  const back = screen.getByRole("button", { name: "Back" });
  vi.useFakeTimers();
  try {
    fireEvent.click(back);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    const find = vi.spyOn(document, "getElementById");
    vi.advanceTimersByTime(200);
    expect(find).not.toHaveBeenCalledWith("email-template-row-tpl_b");
    find.mockRestore();
  } finally {
    vi.useRealTimers();
  }
});

it("switches off only the template whose switch was used, and keeps the open one", async () => {
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Disable Template B" })); });
  expect(requests.filter((r) => !r.startsWith("GET"))).toEqual([expect.stringMatching(/^(PUT|PATCH|POST) \/tpl_b/)]);
  const write = fetch.mock.calls.find(([, options]) => options?.body);
  expect(JSON.parse(write[1].body)).toEqual({ status: "paused" });
  expect(screen.getByDisplayValue("Subject A")).toBeInTheDocument();
});

it("says which tab holds unsaved work, and saves only that part", async () => {
  render(<EmailTemplatesPanelV2 />);
  await typeSubject();
  openTab("Settings");
  expect(screen.getByRole("tab", { name: "Write Not saved" })).toHaveAttribute("aria-selected", "false");
  expect(screen.getByRole("tab", { name: "Settings" })).toHaveAttribute("aria-selected", "true");
  fireEvent.change(screen.getByDisplayValue("Template A"), { target: { value: "Renamed" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save settings" })); });
  expect(requests.filter((r) => !r.startsWith("GET"))).toEqual(["PUT /tpl_a"]);
  expect(JSON.parse(fetch.mock.calls.find(([, options]) => options?.method === "PUT")[1].body)).toMatchObject({ name: "Renamed", mode: "service" });
  expect(screen.getByRole("tab", { name: "Write Not saved" })).toBeInTheDocument();
});

it("saves the typed draft before it publishes that version, from any tab", async () => {
  render(<EmailTemplatesPanelV2 />);
  await typeSubject();
  openTab("Settings");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Publish" })); });
  expect(await screen.findByText("Published")).toBeInTheDocument();
  expect(requests.filter((r) => !r.startsWith("GET"))).toEqual(["PUT /versions/v-a", "POST /versions/v-a/publish"]);
  expect(JSON.parse(fetch.mock.calls.find(([, options]) => options?.method === "PUT")[1].body)).toMatchObject({ subject: "Typed, not saved", blocks });
});

it("opens the Preview tab from Preview, and another template starts on Write", async () => {
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  openTab("Preview");
  // Looking at the tab saves nothing; only the Preview button does.
  expect(requests.filter((r) => !r.startsWith("GET"))).toEqual([]);
  openTab("Write");
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  const frame = await screen.findByTitle("Email preview");
  expect(frame).toHaveAttribute("sandbox", "");
  expect(frame).toHaveAttribute("srcdoc", "<p>Example</p>");
  fireEvent.click(screen.getByRole("button", { name: "Open Template B" }));
  expect(await screen.findByDisplayValue("Subject B")).toBeInTheDocument();
});

it("sends a test only to the address shown, with the sample values", async () => {
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  openTab("Preview");
  fireEvent.change(screen.getByLabelText("Send a test to"), { target: { value: "staff@example.com" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send test" })); });
  expect(await screen.findByText("Test sent")).toBeInTheDocument();
  const sent = fetch.mock.calls.find(([url]) => String(url).endsWith("/versions/v-a/test"));
  expect(JSON.parse(sent[1].body)).toEqual({ toEmail: "staff@example.com", payload: { first_name: "Pat" } });
});

it("asks before it deletes sample data", async () => {
  samples = [{ id: "f-1", name: "First sample", payload: {}, is_default: true }, { id: "f-2", name: "Second sample", payload: {} }];
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  openTab("Preview");
  fireEvent.change(screen.getByLabelText("Sample"), { target: { value: "f-2" } });
  fireEvent.click(screen.getByRole("button", { name: "Delete sample" }));
  expect(question().getByText(/Second sample/)).toBeInTheDocument();
  await act(async () => { fireEvent.click(question().getByRole("button", { name: "Cancel" })); });
  expect(requests.some((r) => r.startsWith("DELETE"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Delete sample" }));
  await act(async () => { fireEvent.click(question().getByRole("button", { name: "Delete sample" })); });
  expect(requests.filter((r) => r.startsWith("DELETE"))).toEqual(["DELETE /fixtures/f-2"]);
});

it("holds the page against a swipe while a new template is open, and lets go on Cancel", async () => {
  render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  const held = () => document.querySelector("[data-swipe-hold]");
  expect(held()).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "New Template" }));
  expect(held()).toContainElement(screen.getByText("New email template"));
  fireEvent.click(within(held()).getByRole("button", { name: "Cancel" }));
  expect(held()).toBeNull();
});

it("names a template problem and a delivery status in words, not as stored", async () => {
  const issue = { id: "issue-2", template_key: "tpl_m", event_type: "missing_payload", workflow: "run-0001", entity_type: "scheduled_services", entity_id: "id-0001", reason: "Missing required variables: first_name" };
  const original = fetch.getMockImplementation();
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  fetch.mockImplementation(async (url, options) => {
    if (String(url).includes("/issues")) return ok({ issues: [issue, { ...issue, id: "issue-3", template_key: "gone.notice", event_type: "new_kind" }] });
    if (String(url).includes("/deliverability")) return ok({ status_counts: { spam_report: 2, delivered: 5 } });
    return original(url, options);
  });
  window.location.hash = "";
  const { container } = render(<EmailTemplatesPanelV2 />);
  await screen.findByDisplayValue("Subject A");
  fireEvent.click(screen.getByRole("button", { name: /^Issues/ }));
  const table = await screen.findByRole("table", { name: "Email issues" });
  for (const words of ["Template M", "Details missing", "Gone notice", "New kind"]) expect(table).toHaveTextContent(words);
  expect(table).toHaveTextContent("Scheduled services");
  expect(table.textContent).not.toMatch(/missing_payload|scheduled_services|tpl_m|0001/);
  fireEvent.click(screen.getByRole("button", { name: /^Deliverability/ }));
  expect(await screen.findByText("Marked as spam")).toBeInTheDocument();
  expect(screen.getByText("Delivered")).toBeInTheDocument();
  expect(container.textContent).not.toContain("spam_report");
});
