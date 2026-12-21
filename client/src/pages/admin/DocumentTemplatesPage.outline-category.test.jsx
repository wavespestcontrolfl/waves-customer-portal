// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DocumentTemplatesPage, { applyTemplateFieldUpdate } from "./DocumentTemplatesPage";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));

beforeEach(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Element.prototype.scrollIntoView = vi.fn();
  adminFetch.mockReset();
  adminFetch.mockImplementation((path) => {
    if (path.startsWith("/admin/document-templates?")) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ templates: [] }) });
    }
    if (path.startsWith("/admin/document-templates/treatment_outline.") && path.includes("/contracts") === false) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ template: null, versions: [] }) });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("applyTemplateFieldUpdate switches new drafts cleanly to and from treatment_outline view-only defaults", () => {
  const draft = {
    category: "service_agreement",
    documentType: "service_agreement",
    requiresSignature: true,
    reminderScheduleDays: [1, 3, -1],
  };

  const outline = applyTemplateFieldUpdate(draft, "category", "treatment_outline", { isNew: true });
  expect(outline).toMatchObject({
    category: "treatment_outline",
    documentType: "treatment_outline",
    requiresSignature: false,
    reminderScheduleDays: [],
  });

  const backToAgreement = applyTemplateFieldUpdate(outline, "category", "service_agreement", { isNew: true });
  expect(backToAgreement).toMatchObject({
    category: "service_agreement",
    documentType: "service_agreement",
    requiresSignature: true,
    reminderScheduleDays: [1, 3, -1],
  });

  // Saved outlines (isNew: false) recategorized to any destination also get valid matching settings.
  const savedOutline = {
    category: "treatment_outline",
    documentType: "treatment_outline",
    requiresSignature: false,
    reminderScheduleDays: [],
  };
  expect(applyTemplateFieldUpdate(savedOutline, "category", "prep_form", { isNew: false })).toMatchObject({
    category: "prep_form",
    documentType: "prep_form",
    requiresSignature: true,
    reminderScheduleDays: [1, 3, -1],
  });
  expect(applyTemplateFieldUpdate(savedOutline, "category", "wdo", { isNew: false })).toMatchObject({
    category: "wdo",
    documentType: "wdo_notice",
    requiresSignature: true,
    reminderScheduleDays: [1, 3, -1],
  });
  expect(applyTemplateFieldUpdate(savedOutline, "category", "notice", { isNew: false })).toMatchObject({
    category: "notice",
    documentType: "notice",
    requiresSignature: true,
    reminderScheduleDays: [1, 3, -1],
  });
  expect(applyTemplateFieldUpdate(savedOutline, "category", "general", { isNew: false })).toMatchObject({
    category: "general",
    documentType: "other",
    requiresSignature: true,
    reminderScheduleDays: [1, 3, -1],
  });
  expect(applyTemplateFieldUpdate(savedOutline, "category", "marketing", { isNew: false })).toMatchObject({
    category: "marketing",
    documentType: "customer_guide",
    requiresSignature: false,
    reminderScheduleDays: [],
  });
});

it("selecting Treatment outline when creating a new template sets view-only defaults before saving", async () => {
  adminFetch.mockImplementation((path, options = {}) => {
    if (path.startsWith("/admin/document-templates?")) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ templates: [] }) });
    }
    if (path === "/admin/document-templates" && options.method === "POST") {
      return Promise.resolve({
        ok: true,
        status: 201,
        json: async () => ({
          template: {
            templateKey: "treatment_outline.custom_test",
            name: "Custom Outline",
            category: "treatment_outline",
            documentType: "treatment_outline",
            requiresSignature: false,
            reminderScheduleDays: [],
            activeVersion: { versionNumber: 1, title: "Custom Outline", body: "Outline body" },
          },
          versions: [],
        }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  });

  render(<DocumentTemplatesPage />);
  fireEvent.click(await screen.findByRole("button", { name: "New template" }));

  const eSignCheckbox = screen.getByLabelText("Requires e-sign");
  expect(eSignCheckbox).toBeChecked();

  fireEvent.change(screen.getByLabelText("Category"), { target: { value: "treatment_outline" } });
  expect(eSignCheckbox).not.toBeChecked();

  fireEvent.change(screen.getByLabelText("Template key"), { target: { value: "treatment_outline.custom_test" } });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Custom Outline" } });
  fireEvent.change(screen.getByLabelText("Document title"), { target: { value: "Custom Outline" } });
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Outline body" } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));

  await waitFor(() => {
    expect(adminFetch.mock.calls.some(([p, opts]) => p === "/admin/document-templates" && opts?.method === "POST")).toBe(true);
  });
  const postCall = adminFetch.mock.calls.find(([p, opts]) => p === "/admin/document-templates" && opts?.method === "POST");
  expect(postCall).toBeTruthy();
  expect(postCall[1].body).toMatchObject({
    category: "treatment_outline",
    documentType: "treatment_outline",
    requiresSignature: false,
    reminderScheduleDays: [],
  });
});

it("Preview forwards edited signerDisclosure alongside title and body for saved outlines", async () => {
  const OUTLINE = {
    templateKey: "treatment_outline.drywood_termite_foam",
    name: "Drywood Outline",
    category: "treatment_outline",
    documentType: "treatment_outline",
    status: "active",
    requiresSignature: false,
    variables: [],
    tags: [],
  };
  adminFetch.mockImplementation((path, options = {}) => {
    if (path.startsWith("/admin/document-templates?")) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ templates: [OUTLINE] }) });
    }
    if (path === `/admin/document-templates/${OUTLINE.templateKey}` && !options.method) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          template: {
            ...OUTLINE,
            activeVersion: {
              versionNumber: 1,
              title: "Drywood Termite Outline Title",
              body: "Provide unobstructed access.",
              signerDisclosure: "Original disclosure",
            },
          },
          versions: [],
        }),
      });
    }
    if (path === `/admin/document-templates/${OUTLINE.templateKey}/preview` && options.method === "POST") {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          rendered: { title: options.body.draft.title, body: options.body.draft.body, unresolvedVariables: [] },
        }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  });

  render(<DocumentTemplatesPage />);
  fireEvent.click(await screen.findByRole("button", { name: /Drywood Outline/ }));
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  await screen.findByDisplayValue("Drywood Termite Outline Title");
  fireEvent.change(screen.getByLabelText("Signer disclosure"), { target: { value: "Edited disclosure wording" } });
  fireEvent.click(screen.getAllByRole("button", { name: "Preview" })[0]);

  await waitFor(() => {
    expect(adminFetch.mock.calls.some(([p, opts]) => p === `/admin/document-templates/${OUTLINE.templateKey}/preview` && opts?.method === "POST")).toBe(true);
  });
  const previewCall = adminFetch.mock.calls.find(([p, opts]) => p === `/admin/document-templates/${OUTLINE.templateKey}/preview` && opts?.method === "POST");
  expect(previewCall[1].body.draft).toEqual({
    title: "Drywood Termite Outline Title",
    body: "Provide unobstructed access.",
    signerDisclosure: "Edited disclosure wording",
  });
});
