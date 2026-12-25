// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { parseExpression } from "@babel/parser";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import AdminTabRedirect from "./AdminTabRedirect";
import { isPathAdminOnly } from "../../config/adminNavigation";

const app = readFileSync("src/App.jsx", "utf8");
const indexRedirect = readFileSync("src/components/AdminIndexRedirect.jsx", "utf8");
const fieldViewEntry = readFileSync("src/components/AdminFieldViewEntry.jsx", "utf8");
// Child route names may also exist in Tech. Check the admin parent only.
const adminStart = app.indexOf('<Route path="/admin"');
const adminRoutes = app.slice(adminStart, app.indexOf('\n          </Route>', adminStart));
const cases = [
  ["content-engine", "blog", "autopilot"],
  ["data-hygiene", "agents", "activity"],
  ["agent-decisions", "agents", "overview"],
  ["drafts", "agents", "drafts"],
  ["health", "customers", "health", "view"],
  ["documents", "contracts", "templates"],
  ["document-requests", "contracts", "requests"],
  ["discounts", "service-library", "discounts"],
  ["price-match", "inventory", "price-match"],
];

const retiredNavigateCases = [
  ["content-registry", "/admin/blog"],
  ["pricing", "/admin/pricing-logic"],
  ["pricing-reality-check", "/admin/pricing-logic"],
];

function Probe() {
  const location = useLocation();
  const navigate = useNavigate();
  return <><output data-testid="location">{location.pathname}{location.search}{location.hash}</output>
    <button onClick={() => navigate(-1)}>Back</button>
    <button onClick={() => navigate(1)}>Forward</button></>;
}

afterEach(cleanup);

describe("App's existing admin aliases", () => {
  it.each(cases)("preserves context and history for %s", (source, target, leaf, queryKey = "tab") => {
    // Read the real JSX declaration, so a query-dropping Navigate in App fails
    // even if the redirect helper's independent unit tests remain green.
    expect(adminStart).toBeGreaterThanOrEqual(0);
    const declaration = adminRoutes.match(new RegExp(`<Route path="${source}" element=\\{([^\\n]+?)\\} />`));
    expect(declaration).not.toBeNull();
    const opening = parseExpression(declaration[1], { plugins: ["jsx"] }).openingElement;
    expect(opening.name.name).toBe("AdminTabRedirect");
    const props = Object.fromEntries(opening.attributes.map((a) => [a.name.name, a.value.value]));
    expect(props.to).toBe(`/admin/${target}`);
    expect(props.tab).toBe(leaf);
    expect(props.queryKey || "tab").toBe(queryKey);
    expect(isPathAdminOnly(`/admin/${source}`)).toBe(true);
    const initial = `/admin/${source}?${queryKey}=obsolete&status=auto_applied&id=fixture-123&filter=a&filter=b#evidence`;
    render(<MemoryRouter initialEntries={["/before", initial]} initialIndex={1}>
      <Routes>
        <Route path={`/admin/${source}`} element={<AdminTabRedirect {...props} />} />
        <Route path="*" element={<Probe />} />
      </Routes>
    </MemoryRouter>);
    const actual = new URL(screen.getByTestId("location").textContent, "https://fixture.invalid");
    expect(actual.pathname).toBe(`/admin/${target}`);
    expect(actual.searchParams.get(queryKey)).toBe(leaf);
    expect(actual.searchParams.get("status")).toBe("auto_applied");
    expect(actual.searchParams.get("id")).toBe("fixture-123");
    expect(actual.searchParams.getAll("filter")).toEqual(["a", "b"]);
    expect(actual.hash).toBe("#evidence");
    fireEvent.click(screen.getByText("Back"));
    expect(screen.getByTestId("location").textContent).toBe("/before");
    fireEvent.click(screen.getByText("Forward"));
    expect(screen.getByTestId("location").textContent).toBe(`${actual.pathname}${actual.search}${actual.hash}`);
  });

  it("opens an old Recruiting link on the same applicant and stage in Staff", () => {
    const declaration = adminRoutes.match(/<Route path="recruiting" element=\{(.+?)\} \/>\n/);
    const opening = parseExpression(declaration[1], { plugins: ["jsx"] }).openingElement;
    expect(opening.name.name).toBe("AdminTabRedirect");
    expect(isPathAdminOnly("/admin/recruiting")).toBe(true);
    const props = Object.fromEntries(opening.attributes.map((a) => [a.name.name, a.value.value
      ?? Object.fromEntries(a.value.expression.properties.map((p) => [p.key.name, p.value.value]))]));
    render(<MemoryRouter initialEntries={["/admin/recruiting?tab=interview&application=app-1"]}>
      <Routes>
        <Route path="/admin/recruiting" element={<AdminTabRedirect {...props} />} />
        <Route path="*" element={<Probe />} />
      </Routes>
    </MemoryRouter>);
    const actual = new URL(screen.getByTestId("location").textContent, "https://fixture.invalid");
    expect(actual.pathname).toBe("/admin/timetracking");
    expect(Object.fromEntries(actual.searchParams)).toEqual({ tab: "recruiting", stage: "interview", application: "app-1" });
  });

  it.each([
    ["", { tab: "truck" }],
    ["?tab=stops&tech=t1", { tab: "truck", view: "stops", tech: "t1" }],
    ["?tab=ready", { tab: "truck" }],
  ])("opens an old Truck link%s in Schedule, for a technician too", (search, expected) => {
    const declaration = adminRoutes.match(/<Route path="truck" element=\{(.+?)\} \/>\n/);
    const opening = parseExpression(declaration[1], { plugins: ["jsx"] }).openingElement;
    expect(opening.name.name).toBe("AdminTabRedirect");
    expect(isPathAdminOnly("/admin/truck")).toBe(false);
    const literal = (node) => (node.type === "ArrayExpression" ? node.elements.map(literal) : node.value);
    const props = Object.fromEntries(opening.attributes.map((a) => [a.name.name, a.value.value
      ?? Object.fromEntries(a.value.expression.properties.map((p) => [p.key.name, literal(p.value)]))]));
    render(<MemoryRouter initialEntries={[`/admin/truck${search}`]}>
      <Routes>
        <Route path="/admin/truck" element={<AdminTabRedirect {...props} />} />
        <Route path="*" element={<Probe />} />
      </Routes>
    </MemoryRouter>);
    const actual = new URL(screen.getByTestId("location").textContent, "https://fixture.invalid");
    expect(actual.pathname).toBe("/admin/dispatch");
    expect(Object.fromEntries(actual.searchParams)).toEqual(expected);
  });

  it("opens an old field link to a staff document on the same document in Staff, for a technician too", () => {
    const declaration = adminRoutes.match(/<Route path="today\/documents" element=\{(.+?)\} \/>\n/);
    const props = Object.fromEntries(parseExpression(declaration[1], { plugins: ["jsx"] }).openingElement.attributes.map((a) => [a.name.name, a.value.value]));
    expect(isPathAdminOnly("/admin/today/documents")).toBe(false);
    render(<MemoryRouter initialEntries={["/admin/today/documents?document=doc-1&version=ver-1"]}>
      <Routes>
        <Route path="/admin/today/documents" element={<AdminTabRedirect {...props} />} />
        <Route path="*" element={<Probe />} />
      </Routes>
    </MemoryRouter>);
    expect(screen.getByTestId("location").textContent).toBe("/admin/timetracking?document=doc-1&version=ver-1&tab=documents");
  });

  it.each(retiredNavigateCases)("redirects retired %s bookmark cleanly with replace", (source, target) => {
    const declaration = adminRoutes.match(new RegExp(`<Route path="${source}" element=\\{([^\\n]+?)\\} />`));
    expect(declaration).not.toBeNull();
    const opening = parseExpression(declaration[1], { plugins: ["jsx"] }).openingElement;
    expect(opening.name.name).toBe("Navigate");
    const props = Object.fromEntries(opening.attributes.map((a) => [a.name.name, a.value ? a.value.value : true]));
    expect(props.to).toBe(target);
    expect(props.replace).toBe(true);
    expect(isPathAdminOnly(`/admin/${source}`)).toBe(true);
  });

  it("opens an old truck check link as the pop-up on the Truck tab, for a technician too", () => {
    expect(adminRoutes).toContain('<Route path="today/truck-check" element={<Navigate to="/admin/dispatch?tab=truck&check=1" replace />} />');
    expect(isPathAdminOnly("/admin/today/truck-check")).toBe(false);
  });

  it("opens an old Lawn Diagnostic link as the pop-up on the Lawn SOPs, for a technician too", () => {
    expect(adminRoutes).toContain('<Route path="today/lawn-diagnostic" element={<Navigate to="/admin/dispatch?tab=protocols&view=lawn&tool=Diagnose" replace />} />');
    expect(isPathAdminOnly("/admin/today/lawn-diagnostic")).toBe(false);
  });

  it("opens an old ID guide link on SOPs, for a technician too", () => {
    expect(adminRoutes).toContain('<Route path="today/protocols" element={<Navigate to="/admin/dispatch?tab=protocols" replace />} />');
    expect(isPathAdminOnly("/admin/today/protocols")).toBe(false);
    expect(adminRoutes).toContain('<Route path="today/reference" element={<AdminTabRedirect to="/admin/dispatch" tab="protocols" />} />');
    expect(isPathAdminOnly("/admin/today/reference")).toBe(false);
  });
});

describe("App's /admin index and catch-all", () => {
  it("replaces the /admin entry so Back leaves the dashboard (F0008)", () => {
    // Every sibling redirect passes replace; the index one pushed, so
    // /admin → /admin/dashboard → Back → /admin → /admin/dashboard looped.
    // The index route is role-aware (technicians land on /admin/today, and so
    // does an admin with Field view on) but must still replace; so must the
    // Field view redirect in front of the admin shell.
    expect(adminRoutes).toContain('<Route index element={<AdminIndexRedirect />} />');
    for (const source of [indexRedirect, fieldViewEntry]) {
      const navigates = source.match(/<Navigate\b[^>]*\/>/g) || [];
      expect(navigates.length).toBeGreaterThan(0);
      for (const navigate of navigates) expect(navigate).toMatch(/\sreplace(\s|\/>)/);
    }
    render(<MemoryRouter initialEntries={["/before", "/admin"]} initialIndex={1}>
      <Routes>
        <Route path="/admin">
          <Route index element={<Navigate to="dashboard" replace />} />
          <Route path="dashboard" element={<Probe />} />
        </Route>
        <Route path="*" element={<Probe />} />
      </Routes>
    </MemoryRouter>);
    expect(screen.getByTestId("location").textContent).toBe("/admin/dashboard");
    fireEvent.click(screen.getByText("Back"));
    expect(screen.getByTestId("location").textContent).toBe("/before");
  });

  it("keeps unknown staff URLs inside the admin shell (F0013)", () => {
    const declaration = adminRoutes.match(/<Route path="\*" element=\{([^\n]+?)\} \/>/);
    expect(declaration).not.toBeNull();
    const opening = parseExpression(declaration[1], { plugins: ["jsx"] }).openingElement;
    expect(opening.name.name).toBe("Navigate");
    const props = Object.fromEntries(opening.attributes.map((a) => [a.name.name, a.value ? a.value.value : true]));
    expect(props.to).toBe("/admin/dashboard");
    expect(props.replace).toBe(true);
  });
});
