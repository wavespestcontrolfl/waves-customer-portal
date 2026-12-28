// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SocialVideos from "./SocialVideos";

vi.mock("../../../components/tech/DictationButton", () => ({ default: () => null }));

const API = "/api/admin/social-videos";
const VIDEO = { id: "v1", status: "ready", technician: "Test Tech", caption: "A nest came down.", problems: [], posts: [], video: "https://s.test/v.mp4", poster: null };
let list;
let refuse;
const show = (video) => { list = { status: 200, body: { videos: [{ ...VIDEO, ...video }], platforms: ["instagram", "facebook"] } }; return render(<SocialVideos />); };
const button = (name) => screen.findByRole("button", { name });
const press = async (name) => fireEvent.click(await button(name));
const sent = () => fetch.mock.calls.filter(([, options]) => options.method === "POST").map(([url, options]) => [url.replace(`${API}/v1/`, ""), JSON.parse(options.body)]);

beforeEach(() => {
  refuse = null;
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-admin-token" });
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    if (options.method === "POST") return new Response(JSON.stringify(refuse ? { error: refuse } : { ok: true }), { status: refuse ? 400 : 200 });
    return new Response(JSON.stringify(list.body), { status: list.status });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("posts the edited caption to the sites left on, all on at first", async () => {
  show();
  expect(await button("Instagram")).toHaveAttribute("aria-pressed", "true");
  await press("Facebook");
  fireEvent.change(screen.getByRole("textbox", { name: "Caption" }), { target: { value: "New words" } });
  await press("Post");
  expect(sent()).toEqual([["post", { platforms: ["instagram"], caption: "New words" }]]);
  await button("Post");
});

it("has nothing to post with no site on or no caption", async () => {
  show();
  await press("Instagram");
  await press("Facebook");
  expect(await button("Post")).toBeDisabled();
  expect(document.querySelector("[data-swipe-hold]")).toBeNull();
  await press("Facebook");
  expect(await button("Post")).toBeEnabled();
  fireEvent.change(screen.getByRole("textbox", { name: "Caption" }), { target: { value: " " } });
  expect(await button("Post")).toBeDisabled();
});

it("says why a video did not post by itself, and posts it with new words", async () => {
  show({ problems: [{ text: "Claims a permanent fix" }] });
  expect(await screen.findByText("Claims a permanent fix")).toBeInTheDocument();
  expect(await button("Post")).toBeEnabled();
});

it("says why a post was refused and keeps the caption", async () => {
  refuse = "Contains safety overclaim";
  show();
  fireEvent.change(await screen.findByRole("textbox", { name: "Caption" }), { target: { value: "Totally safe" } });
  await press("Post");
  expect(await screen.findByRole("alert")).toHaveTextContent("Contains safety overclaim");
  expect(document.querySelector("[data-swipe-hold]")).not.toBeNull(); // a swipe to another section would drop it
  expect(screen.getByRole("textbox", { name: "Caption" })).toHaveValue("Totally safe");
});

it.each([
  ["something in view", { status: "held", problems: [{ text: "House number", at: 72, box: {} }] }, "House number at 1:12", "Blur", ["blur", {}]],
  ["a video not made", { status: "failed", problems: [{ text: "Nobody talks in this clip" }] }, "Nobody talks in this clip", "Retry", ["retry", {}]],
  ["one site that refused", { status: "posting", posts: [{ platform: "facebook", status: "posted" }, { platform: "instagram", status: "failed" }] },
    "Instagram did not post", "Retry", ["post", { platforms: ["instagram"], caption: VIDEO.caption }]],
])("shows %s and its way on, never Post", async (_name, video, words, action, call) => {
  show(video);
  expect(await screen.findByText(words)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Post" })).toBeNull();
  await press(action);
  expect(sent()).toEqual([call]);
  await button(action);
});

it("offers only Reject for something said, and warns before posting twice", async () => {
  show({ status: "held", problems: [{ text: "Name said", at: 3 }] });
  await button("Reject");
  expect(screen.getAllByRole("button")).toHaveLength(1);
  cleanup();
  show({ status: "posting", posts: [{ platform: "instagram", status: "unsure" }] });
  expect(await screen.findByText("May already be on Instagram. Look there before Retry.")).toBeInTheDocument();
  expect(await button("Retry")).toBeDisabled();
});

it.each([["ready"], ["held"]])("asks before rejecting a %s video, and keeps it on Cancel", async (status) => {
  show({ status });
  await press("Reject");
  fireEvent.click(await button("Cancel"));
  expect(sent()).toEqual([]);
  await press("Reject");
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Reject" }));
  await waitFor(() => expect(sent()).toEqual([["reject", {}]]));
});

it("posts again to the site that failed, and to one that may have it only when turned on", async () => {
  const posts = [{ platform: "instagram", status: "failed" }, { platform: "facebook", status: "unsure" }];
  show({ status: "posting", posts });
  expect(await button("Facebook")).toHaveAttribute("aria-pressed", "false");
  await press("Retry");
  await waitFor(() => expect(sent()).toEqual([["post", { platforms: ["instagram"], caption: VIDEO.caption }]]));
  await waitFor(async () => expect(await button("Facebook")).toBeEnabled());
  await press("Facebook");
  await press("Retry");
  await waitFor(() => expect(sent()[1]).toEqual(["post", { platforms: ["instagram", "facebook"], caption: VIDEO.caption }]));
  // Still unsure after that: off again.
  await waitFor(async () => expect(await button("Facebook")).toHaveAttribute("aria-pressed", "false"));
});

it("offers nothing to press while a video is posting", async () => {
  show({ status: "posting", posts: [{ platform: "instagram", status: "posting" }] });
  expect(await screen.findByText("Posting to Instagram")).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
});

it("shows nothing when switched off, and says so when the list fails", async () => {
  list = { status: 404, body: { enabled: false } };
  const { container } = render(<SocialVideos />);
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(container).toBeEmptyDOMElement();
  cleanup();
  list = { status: 500, body: {} };
  render(<SocialVideos />);
  expect(await screen.findByText("Videos did not load.")).toBeInTheDocument();
  show();
  await press("Retry");
  expect((await screen.findAllByText("Test Tech")).length).toBeGreaterThan(0);
});
