// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import EmailLike from "./EmailLike";

const message = { id: "m1", from_name: "Pat", likeable: true, reactions: [] };
const thumbsUp = () => screen.queryByRole("button", { name: "Email a thumbs-up to Pat" });
const answer = (ok, body) => { const mock = vi.fn(async () => ({ ok, json: async () => body })); vi.stubGlobal("fetch", mock); return mock; };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("sends a thumbs-up and shows who liked it in place of the button", async () => {
  const fetchMock = answer(true, { office_like: { by: "Sam", at: "2026-12-23T15:00:00Z", status: "sent" } });
  render(<EmailLike message={message} />);
  fireEvent.click(thumbsUp());
  expect(await screen.findByText("Sam · 10:00 AM")).toBeInTheDocument();
  expect(thumbsUp()).toBeNull();
  expect(fetchMock.mock.calls[0][0]).toMatch(/\/admin\/email\/message\/m1\/like$/);
});

it("says why a like was not sent and keeps the button", async () => {
  answer(false, { error: "The like was not sent. Try again." });
  render(<EmailLike message={message} />);
  fireEvent.click(thumbsUp());
  expect(await screen.findByText("The like was not sent. Try again.")).toBeInTheDocument();
  expect(thumbsUp()).toBeEnabled();
});

it("shows their reactions, a like that is not confirmed, and no button where none can go", () => {
  render(<EmailLike message={{ ...message, likeable: false, office_like: { by: "Sam", at: "2026-12-23T15:00:00Z", status: "unconfirmed" },
    reactions: [{ id: "r1", emoji: "❤️", name: "Pat", at: "2026-12-23T16:00:00Z" }] }} />);
  expect(screen.getByText("❤️ Loved · Pat · 11:00 AM")).toBeInTheDocument();
  expect(screen.getByText("Sam · 10:00 AM · not confirmed")).toBeInTheDocument();
  expect(thumbsUp()).toBeNull();
});
