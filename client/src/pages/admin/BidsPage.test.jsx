// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useSearchParams } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("./BidDeskPage", () => ({
  default: function DeskStub() {
    const [params] = useSearchParams();
    return <div data-testid="desk">desk bid={params.get("bid") || ""}</div>;
  },
}));
vi.mock("./BidKitPage", () => ({
  default: function KitStub({ view }) {
    const [params] = useSearchParams();
    return <div data-testid="kit" data-view={view}>kit item={params.get("item") || ""}</div>;
  },
}));

vi.mock("./BuilderProspectsPage", () => ({
  default: function BuildersStub({ view }) {
    return <div data-testid="builders" data-view={view}>builders</div>;
  },
}));
vi.mock("./RestaurantProspectsPage", () => ({
  default: function RestaurantsStub() {
    return <div data-testid="restaurants">restaurants</div>;
  },
}));

vi.mock("./MailProspectsPage", () => ({
  default: function MailStub({ view }) {
    return <div data-testid="mail" data-view={view}>mail</div>;
  },
}));

import BidsPage from "./BidsPage";
import AdminTabRedirect from "../../components/admin/AdminTabRedirect";
import { registerLeaveGuard } from "../../lib/navigation-guard";

function Where() {
  const { pathname, search, hash } = useLocation();
  return <div data-testid="where">{pathname}{search}{hash}</div>;
}

function renderAt(url) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/admin/bids" element={<BidsPage />} />
        <Route path="/admin/bid-desk" element={<AdminTabRedirect to="/admin/bids" />} />
        <Route path="/admin/bid-kit" element={<AdminTabRedirect to="/admin/bids" tab="kit" />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

afterEach(cleanup);

it("opens on Open bids when there is no tab param", () => {
  renderAt("/admin/bids");
  expect(screen.getByRole("heading", { level: 1, name: "Bids" })).toBeInTheDocument();
  expect(screen.getByTestId("desk")).toBeInTheDocument();
  expect(screen.queryByTestId("kit")).toBeNull();
  expect(screen.getByRole("button", { name: "Open" })).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("button", { name: "Kit" })).not.toHaveAttribute("aria-current");
});

it("opens the Bid kit tab for ?tab=kit", () => {
  renderAt("/admin/bids?tab=kit");
  expect(screen.getByTestId("kit")).toBeInTheDocument();
  expect(screen.queryByTestId("desk")).toBeNull();
  expect(screen.getByRole("button", { name: "Kit" })).toHaveAttribute("aria-current", "page");
});

it("switching tabs updates the URL and keeps the other params", () => {
  renderAt("/admin/bids?bid=b1&x=1");
  fireEvent.click(screen.getByRole("button", { name: "Kit" }));
  const where = screen.getByTestId("where").textContent;
  expect(where.startsWith("/admin/bids?")).toBe(true);
  const params = new URLSearchParams(where.split("?")[1]);
  expect(params.get("tab")).toBe("kit");
  expect(params.get("bid")).toBe("b1");
  expect(params.get("x")).toBe("1");
  expect(screen.getByTestId("kit")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  const back = new URLSearchParams(screen.getByTestId("where").textContent.split("?")[1]);
  expect(back.has("tab")).toBe(false);
  expect(back.get("bid")).toBe("b1");
  expect(screen.getByTestId("desk")).toHaveTextContent("bid=b1");
});

it("redirects /admin/bid-desk to Open bids and keeps ?bid= and the hash", () => {
  renderAt("/admin/bid-desk?bid=abc-123#checklist");
  expect(screen.getByTestId("where")).toHaveTextContent("/admin/bids?bid=abc-123#checklist");
  expect(screen.getByTestId("desk")).toHaveTextContent("bid=abc-123");
});

it("redirects plain /admin/bid-desk to /admin/bids", () => {
  renderAt("/admin/bid-desk");
  expect(screen.getByTestId("where").textContent).toBe("/admin/bids");
  expect(screen.getByTestId("desk")).toBeInTheDocument();
});

it("redirects /admin/bid-kit to the kit tab and keeps ?item= and the hash", () => {
  renderAt("/admin/bid-kit?item=i9#row");
  const where = screen.getByTestId("where").textContent;
  expect(where.startsWith("/admin/bids?")).toBe(true);
  expect(where.endsWith("#row")).toBe(true);
  const params = new URLSearchParams(where.split("?")[1].split("#")[0]);
  expect(params.get("tab")).toBe("kit");
  expect(params.get("item")).toBe("i9");
  expect(screen.getByTestId("kit")).toHaveTextContent("item=i9");
});

it("redirects plain /admin/bid-kit to /admin/bids?tab=kit", () => {
  renderAt("/admin/bid-kit");
  expect(screen.getByTestId("where").textContent).toBe("/admin/bids?tab=kit");
});

it("opens the Builders tab for ?tab=builders", () => {
  renderAt("/admin/bids?tab=builders");
  expect(screen.getByTestId("builders")).toBeInTheDocument();
  expect(screen.queryByTestId("desk")).toBeNull();
  expect(screen.queryByTestId("kit")).toBeNull();
  expect(screen.getByRole("button", { name: "Builders" })).toHaveAttribute("aria-current", "page");
});

it("switching to Builders sets ?tab=builders, and an unknown tab falls back to Open bids", () => {
  renderAt("/admin/bids?tab=nope");
  expect(screen.getByTestId("desk")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Builders" }));
  expect(new URLSearchParams(screen.getByTestId("where").textContent.split("?")[1]).get("tab")).toBe("builders");
  expect(screen.getByTestId("builders")).toBeInTheDocument();
});

it("opens the Restaurants tab for ?tab=restaurants; switching to it sets the param", () => {
  renderAt("/admin/bids?tab=restaurants");
  expect(screen.getByTestId("restaurants")).toBeInTheDocument();
  expect(screen.queryByTestId("builders")).toBeNull();
  expect(screen.getByRole("button", { name: "Restaurants" })).toHaveAttribute("aria-current", "page");
  fireEvent.click(screen.getByRole("button", { name: "Builders" }));
  expect(screen.getByTestId("builders")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Restaurants" }));
  expect(new URLSearchParams(screen.getByTestId("where").textContent.split("?")[1]).get("tab")).toBe("restaurants");
  expect(screen.getByTestId("restaurants")).toBeInTheDocument();
});

it("opens the Mail tab for ?tab=mail; switching to it sets the param", () => {
  renderAt("/admin/bids?tab=mail");
  expect(screen.getByTestId("mail")).toBeInTheDocument();
  expect(screen.queryByTestId("restaurants")).toBeNull();
  expect(screen.getByRole("button", { name: "Mail" })).toHaveAttribute("aria-current", "page");
  fireEvent.click(screen.getByRole("button", { name: "Restaurants" }));
  expect(screen.getByTestId("restaurants")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Mail" }));
  expect(new URLSearchParams(screen.getByTestId("where").textContent.split("?")[1]).get("tab")).toBe("mail");
  expect(screen.getByTestId("mail")).toBeInTheDocument();
});

it("keeps a tab's second row in the URL: the first view needs no param, and another tab drops it", async () => {
  renderAt("/admin/bids?tab=kit&item=i9");
  const query = () => new URLSearchParams(screen.getByTestId("where").textContent.split("?")[1]);
  expect(screen.getByTestId("kit")).toHaveAttribute("data-view", "checklist");
  fireEvent.click(screen.getByRole("button", { name: "Facts" }));
  await waitFor(() => expect(screen.getByTestId("kit")).toHaveAttribute("data-view", "facts"));
  expect(screen.getByRole("button", { name: "Facts" })).toHaveAttribute("aria-current", "page");
  expect(query().get("view")).toBe("facts");
  expect(query().get("item")).toBe("i9");
  fireEvent.click(screen.getByRole("button", { name: "Checklist" }));
  await waitFor(() => expect(query().has("view")).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Facts" }));
  await waitFor(() => expect(query().get("view")).toBe("facts"));
  fireEvent.click(screen.getByRole("button", { name: "Mail" }));
  await waitFor(() => expect(screen.getByTestId("mail")).toHaveAttribute("data-view", "live"));
  expect(query().has("view")).toBe(false);
});

it("asks before a tab or a view change leaves unsaved work", async () => {
  const unregister = registerLeaveGuard(() => true);
  try {
    renderAt("/admin/bids?tab=kit");
    fireEvent.click(screen.getByRole("button", { name: "Facts" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("kit")).toHaveAttribute("data-view", "checklist");

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard changes" }));
    expect(await screen.findByTestId("desk")).toBeInTheDocument();
  } finally {
    unregister();
  }
});
