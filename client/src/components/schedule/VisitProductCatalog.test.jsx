// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../utils/admin-fetch";
import { withVisitProducts } from "./VisitProductCatalog";

vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
const Panel = withVisitProducts(({ catalog, visitId }) => <div>{visitId} • {catalog[0].name}</div>, "catalog");
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("waits for a current catalog and retries a failed load before mounting a visit form", async () => {
  adminFetch.mockRejectedValueOnce(new Error("Network")).mockResolvedValueOnce({ products: [{ name: "Fixture" }] });
  render(<Panel visitId="Visit" onClose={vi.fn()} />);
  expect(screen.getByRole("status")).toHaveTextContent("Loading visit products");
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Visit • Fixture")).toBeVisible();
  expect(adminFetch).toHaveBeenCalledTimes(2);
});

it("allows cancellation while loading and aborts the request on close", () => {
  adminFetch.mockReturnValue(new Promise(() => {}));
  const onClose = vi.fn();
  const view = render(<Panel onClose={onClose} />);
  const [path, { signal }] = adminFetch.mock.calls[0];
  expect(path).toBe("/admin/dispatch/products/catalog?fields=form");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledOnce();
  view.unmount();
  expect(signal.aborted).toBe(true);
});
