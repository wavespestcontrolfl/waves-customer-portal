// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import MessageBody from "./MessageBody";

const src = "data:image/png;base64,cG5n";
const answers = (...bodies) => {
  const fetchMock = vi.fn();
  bodies.forEach((body) => fetchMock.mockResolvedValueOnce({ ok: Boolean(body), status: body ? 200 : 502, json: async () => body }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};
const frameHtml = () => screen.getByTitle("Email body").getAttribute("srcdoc");
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("puts a picture where the email's text has it, and an attached one under it", async () => {
  const fetchMock = answers({ pictures: [{ cid: "a&b@x", name: "lawn.png", src }, { cid: null, name: "ants.png", src }], missed: 0 });
  render(<MessageBody message={{ id: "m1", body_html: '<img src="cid:a%26b@x">' }} />);
  const firstFrame = screen.getByTitle("Email body");
  expect(await screen.findByAltText("ants.png")).toHaveAttribute("src", src);
  expect(frameHtml()).toContain(`<img src="${src}">`);
  expect(screen.queryByAltText("lawn.png")).toBeNull();
  // A frame that reloads can measure itself as empty, so the pictures come in a new one.
  expect(screen.getByTitle("Email body")).not.toBe(firstFrame);
  expect(fetchMock.mock.calls[0][0]).toMatch(/\/admin\/email\/message\/m1\/pictures$/);
});

it("says when pictures did not load, and Retry brings them", async () => {
  answers(null, { pictures: [{ cid: "a@x", name: "lawn.png", src }], missed: 0 });
  render(<MessageBody message={{ id: "m1", body_html: '<img src="cid:a@x">' }} />);
  expect(await screen.findByText("Some pictures did not load.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /retry|try again/i }));
  await vi.waitFor(() => expect(frameHtml()).toContain(src));
  expect(screen.queryByText("Some pictures did not load.")).toBeNull();
});

it("asks Gmail for nothing when an email carries no pictures of its own", () => {
  const fetchMock = answers();
  render(<><MessageBody message={{ id: "m1", body_text: "Hello", attachments: [{ mime_type: "application/pdf" }] }} />
    <MessageBody message={{ id: "sent:1", body_text: "Sent", attachments: [{ mime_type: "image/png" }] }} /></>);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("shows a photo attached to an email we sent, which is saved without a list of its files", async () => {
  answers({ pictures: [{ cid: null, name: "lawn.png", src }], missed: 0 });
  render(<MessageBody message={{ id: "m1", body_text: "Sent", has_attachments: true, attachments: [] }} />);
  expect(await screen.findByAltText("lawn.png")).toHaveAttribute("src", src);
});
