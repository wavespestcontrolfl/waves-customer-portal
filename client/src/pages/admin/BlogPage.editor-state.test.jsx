// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

vi.mock("./AutonomousContentReviewPage", () => ({
  default: () => <div>Autopilot</div>,
}));

import BlogPage from "./BlogPage";

// Audit 2026-10-30 (BLOG-01, 06, 07, 08, 11, 12): editor responses keep
// unsaved edits, failures say so, removal shows the draft it left, the Posts
// search keeps focus while loading, and the list pages past one response.

const basePost = {
  id: "post-17",
  title: "Synthetic termite guide",
  content: "Synthetic article content",
  meta_description: "Synthetic description",
  keyword: "synthetic termites",
  tag: "Termites",
  city: "Sarasota",
  status: "draft",
  author_slug: "author-1",
  service_areas_tag: ["Sarasota"],
  related_services: [],
  target_sites: ["wavespestcontrol.com"],
  hero_image_alt: "Synthetic termite evidence",
  featured_image_url: "https://example.invalid/old.jpg",
  word_count: 3,
  seo_score: 72,
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

let routes;
function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, options = {}) => {
      const parsed = new URL(String(url), "http://localhost");
      const key = `${options.method || "GET"} ${parsed.pathname}`;
      const handler = routes[key];
      if (handler) return handler(parsed, options);
      if (parsed.pathname === "/api/admin/content/authors")
        return json({ authors: [] });
      if (parsed.pathname === "/api/public/service-areas")
        return json({ serviceAreas: [] });
      return json({});
    }),
  );
}

function openEditor(post) {
  routes["GET /api/admin/content/blog/post-17"] = () => json({ post });
  render(
    <MemoryRouter initialEntries={["/admin/blog?post=post-17"]}>
      <BlogPage />
    </MemoryRouter>,
  );
  return screen.findByDisplayValue(post.title);
}

beforeEach(() => {
  _resetAdminReadCacheForTests();
  localStorage.setItem("waves_admin_token", "synthetic-token");
  routes = {};
  stubFetch();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Blog editor keeps unsaved edits (BLOG-06)", () => {
  it("a status refresh takes the Astro state but not the saved title", async () => {
    const open = { ...basePost, astro_status: "pr_open", astro_branch_name: "b-1", astro_pr_number: 7 };
    routes["POST /api/admin/content/blog/post-17/refresh-astro"] = () =>
      json({
        success: true,
        post: { ...open, astro_preview_url: "https://preview.invalid/p" },
      });
    const title = await openEditor(open);
    fireEvent.change(title, { target: { value: "Corrected title" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));

    await screen.findByRole("link", { name: /open preview/i });
    expect(screen.getByDisplayValue("Corrected title")).toBeInTheDocument();
  });

  it("hides removed paid AI Optimize and Regenerate image buttons", async () => {
    await openEditor(basePost);
    expect(screen.queryByRole("button", { name: /Optimize/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Regenerate image/i })).not.toBeInTheDocument();
  });
});

describe("Blog editor fields", () => {
  it("saves each edited detail and flags a meta description that is too short", async () => {
    let saved;
    routes["PUT /api/admin/content/blog/post-17"] = (_url, options) => {
      saved = JSON.parse(options.body);
      return json({ post: { ...basePost, ...saved } });
    };
    await openEditor(basePost);
    const edits = {
      Title: "New title", Keyword: "new keyword", Tag: "Ants",
      "Meta description": "Too short", "Post content": "New body text",
    };
    for (const [label, value] of Object.entries(edits)) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    expect(screen.getByLabelText("City")).toHaveAttribute("readonly");
    expect(screen.getByText(/^9 characters/)).toHaveClass("text-alert-fg");
    expect(screen.getByText("3 words")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saved).toMatchObject({
        title: "New title", keyword: "new keyword", tag: "Ants",
        meta_description: "Too short", content: "New body text",
      }),
    );
  });

  it("saves the byline, category and service areas", async () => {
    let saved;
    routes["PUT /api/admin/content/blog/post-17"] = (_url, options) => {
      saved = JSON.parse(options.body);
      return json({ post: { ...basePost, ...saved } });
    };
    routes["GET /api/admin/content/authors"] = () =>
      json({ authors: [{ slug: "author-1", name: "Writer" }, { slug: "tech-1", name: "Licensed", fdacs_license: "JE1" }] });
    routes["GET /api/public/service-areas"] = () =>
      json({ serviceAreas: [{ slug: "sarasota", city: "Sarasota" }, { slug: "venice", city: "Venice" }] });
    await openEditor({ ...basePost, fact_checked_at: "2026-07-15T00:00:00.000Z" });

    await screen.findByRole("option", { name: "Licensed (JE1)" });
    const reviewer = screen.getByLabelText("Technical reviewer");
    expect([...reviewer.options].map((option) => option.text)).toEqual(["None", "Licensed"]);
    expect(screen.getByLabelText("Fact-check date")).toHaveValue("2026-07-15");
    const edits = {
      Author: "tech-1", "Technical reviewer": "tech-1", "Technical review date": "2026-08-01",
      "Fact-check date": "", Category: "termite", "Post type": "cost", "Hero image alt text": "New alt",
    };
    for (const [label, value] of Object.entries(edits)) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    expect(screen.getByRole("button", { name: "Sarasota" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Venice" }));
    fireEvent.click(screen.getByRole("button", { name: "Sarasota" }));

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saved).toMatchObject({
        author_slug: "tech-1", reviewer_slug: "tech-1", technically_reviewed_at: "2026-08-01",
        fact_checked_at: null, category: "termite", post_type: "cost",
        hero_image_alt: "New alt", service_areas_tag: ["Venice"],
      }),
    );
  });
});

describe("Blog editor answers beside the button", () => {
  it("shows a stored topic the fixed list never had, and saves it back", async () => {
    let saved;
    routes["PUT /api/admin/content/blog/post-17"] = (_url, options) => {
      saved = JSON.parse(options.body);
      return json({ post: { ...basePost, ...saved } });
    };
    const title = await openEditor({ ...basePost, tag: "Lawn Disease" });
    expect(screen.getByLabelText("Tag")).toHaveValue("Lawn Disease");
    fireEvent.change(screen.getByLabelText("Tag"), { target: { value: "Ants" } });
    // Still a choice after another one was picked.
    fireEvent.change(screen.getByLabelText("Tag"), { target: { value: "Lawn Disease" } });
    fireEvent.change(title, { target: { value: "New title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saved).toMatchObject({ tag: "Lawn Disease", title: "New title" }));
  });

  it("Save shows it is working, sends once and goes back to the list", async () => {
    let finish;
    const puts = [];
    routes["PUT /api/admin/content/blog/post-17"] = (_url, options) => {
      puts.push(JSON.parse(options.body));
      return new Promise((resolve) => {
        finish = () => resolve(json({ post: { ...basePost, ...puts.at(-1) } }));
      });
    };
    const confirm = vi.spyOn(window, "confirm");
    const title = await openEditor(basePost);
    fireEvent.change(title, { target: { value: "New title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const busy = screen.getByRole("button", { name: "Save" });
    await waitFor(() => expect(busy).toHaveAttribute("aria-busy", "true"));
    expect(busy).toBeDisabled();
    fireEvent.click(busy);
    // Nothing in the Publishing card starts while the save is on its way.
    expect(screen.getByRole("button", { name: "Create preview" })).toBeDisabled();
    await act(async () => finish());

    // One tap saves and returns to the list, with no question about saved edits.
    await waitFor(() => expect(screen.queryByDisplayValue("New title")).not.toBeInTheDocument());
    expect(await screen.findByRole("searchbox", { name: "Search posts" })).toBeInTheDocument();
    expect(puts).toHaveLength(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("typing done while a save is on its way stays in the post, unsaved", async () => {
    let finish;
    routes["PUT /api/admin/content/blog/post-17"] = (_url, options) =>
      new Promise((resolve) => {
        finish = () => resolve(json({ post: { ...basePost, ...JSON.parse(options.body) } }));
      });
    const title = await openEditor(basePost);
    fireEvent.change(title, { target: { value: "New title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeDisabled());
    fireEvent.change(screen.getByLabelText("Keyword"), { target: { value: "typed late" } });
    await act(async () => finish());

    expect(await screen.findByRole("button", { name: "Save" })).toBeEnabled();
    expect(screen.getByLabelText("Keyword")).toHaveValue("typed late");
    expect(screen.getByDisplayValue("New title")).toBeInTheDocument();
  });

  it("a cleared body keeps its box, so new text can go in", async () => {
    await openEditor(basePost);
    const body = screen.getByLabelText("Post content");
    fireEvent.change(body, { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Post content"), { target: { value: "Rewritten body" } });
    expect(screen.getByLabelText("Post content")).toHaveValue("Rewritten body");
  });

  it("a failed save says so beside Save and keeps the edit", async () => {
    routes["PUT /api/admin/content/blog/post-17"] = () => json({ error: "Synthetic save refusal" }, 500);
    const title = await openEditor(basePost);
    fireEvent.change(title, { target: { value: "New title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save: Synthetic save refusal");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByDisplayValue("New title")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("a refused publish says so in the Publishing card, and a failed save stops it first", async () => {
    routes["PUT /api/admin/content/blog/post-17"] = (_url, options) => json({ post: { ...basePost, ...JSON.parse(options.body) } });
    routes["POST /api/admin/content/blog/post-17/publish-astro"] = () => json({ error: "Synthetic publish refusal" }, 409);
    await openEditor(basePost);
    fireEvent.click(screen.getByRole("button", { name: "Create preview" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't publish: Synthetic publish refusal");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    routes["PUT /api/admin/content/blog/post-17"] = () => json({ error: "Synthetic save refusal" }, 500);
    fetch.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Create preview" }));
    expect(await screen.findByText("Couldn't save: Synthetic save refusal")).toBeInTheDocument();
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/publish-astro"))).toBe(false);
  });

  it("a share answers beside the button, naming what failed", async () => {
    routes["POST /api/admin/content/blog/post-17/share-social"] = () =>
      json({ platforms: [{ platform: "facebook", success: true }, { platform: "instagram", error: "Synthetic refusal" }] });
    await openEditor({ ...basePost, status: "published", astro_status: "live", astro_live_url: "https://live.invalid/p" });
    fireEvent.click(screen.getByRole("button", { name: "Share to social" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Shared to: facebook. Failed: instagram: Synthetic refusal");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("Back asks before dropping unsaved edits, and not when there are none", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const title = await openEditor(basePost);
    fireEvent.change(title, { target: { value: "New title" } });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue("New title")).toBeInTheDocument();

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByDisplayValue("New title")).not.toBeInTheDocument());

    cleanup();
    confirm.mockClear();
    await openEditor(basePost);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByDisplayValue(basePost.title)).not.toBeInTheDocument());
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("Blog editor failures are visible (BLOG-11)", () => {
  it("a failed status refresh says so", async () => {
    routes["POST /api/admin/content/blog/post-17/refresh-astro"] = () =>
      json({ error: "Pages API down" }, 503);
    await openEditor({ ...basePost, astro_status: "pr_open", astro_branch_name: "b-1", astro_pr_number: 7 });
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Couldn't refresh the publish status/,
    );
  });

  it("shows an update error on a live post while keeping Preview update available", async () => {
    await openEditor({
      ...basePost,
      status: "published",
      astro_status: "live",
      astro_live_url: "https://www.wavespestcontrol.invalid/pest-control/synthetic/",
      astro_publish_error: "Live post uses interactive MDX",
    });
    expect(screen.getByText(/Live post uses interactive MDX/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview update" })).toBeInTheDocument();
  });
});

describe("Live posts publish in-place update PRs without unpublishing", () => {
  it("saves edits and calls publish-astro directly from Preview update", async () => {
    const live = {
      ...basePost,
      status: "published",
      astro_status: "live",
      astro_live_url: "https://www.wavespestcontrol.invalid/pest-control/synthetic/",
    };
    let saved = false;
    let published = false;
    routes["PUT /api/admin/content/blog/post-17"] = () => {
      saved = true;
      return json({ post: { ...live, title: "Updated live title" } });
    };
    routes["POST /api/admin/content/blog/post-17/publish-astro"] = () => {
      published = true;
      return json({
        pr_number: 42,
        branch: "content/blog-update",
        preview_url: "https://preview.invalid/update",
      });
    };
    const title = await openEditor(live);
    fireEvent.change(title, { target: { value: "Updated live title" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview update" }));

    await screen.findByRole("link", { name: /open preview/i });
    expect(saved).toBe(true);
    expect(published).toBe(true);
  });

  it("disables Unpublish while Publish Update is in flight so they cannot race", async () => {
    const live = {
      ...basePost,
      status: "published",
      astro_status: "live",
      astro_live_url: "https://www.wavespestcontrol.invalid/pest-control/synthetic/",
    };
    let finishPublish;
    routes["PUT /api/admin/content/blog/post-17"] = () => json({ post: live });
    routes["POST /api/admin/content/blog/post-17/publish-astro"] = () =>
      new Promise((resolve) => {
        finishPublish = () =>
          resolve(
            json({
              pr_number: 43,
              branch: "content/blog-update-2",
              preview_url: "https://preview.invalid/update-2",
            }),
          );
      });
    await openEditor(live);
    fireEvent.click(screen.getByRole("button", { name: "Preview update" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Unpublish" })).toBeDisabled(),
    );
    await act(async () => finishPublish());
    await screen.findByRole("link", { name: /open preview/i });
  });
});

describe("Editor says only what staff act on", () => {
  it("has one title, no standing sentence, and a length note only when the description is off target", async () => {
    await openEditor({ ...basePost, meta_description: "x".repeat(130) });
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Blog");
    expect(document.body).not.toHaveTextContent(/Content editor|Aim for|min read|SEO \d|Publishes to wavespestcontrol/);
    expect(screen.getByText("3 words")).toBeInTheDocument();
    cleanup();
    await openEditor({ ...basePost, meta_description: "Too short" });
    expect(screen.getByText("9 characters. Aim for 115 to 160.")).toHaveClass("text-alert-fg");
  });
});

describe("Optimization suggestions", () => {
  const suggestions = {
    suggested_title: "Better title", suggested_meta: "Better description", suggested_keyword: "better keyword",
    seo_improvements: ["Add a table"], missing_internal_links: [{ anchor_text: "termite help", url: "/termite-control-venice-fl/" }],
    estimated_new_score: 88,
  };

  it("shows every suggestion and applies only the description and keyword", async () => {
    const title = await openEditor({ ...basePost, optimization_suggestions: suggestions });
    for (const text of [/Better title/, /Better description/, /better keyword/, /Add a table/, /termite help/, /\/termite-control-venice-fl\//, /88/])
      expect(document.body).toHaveTextContent(text);

    fireEvent.click(screen.getByRole("button", { name: /^Apply/ }));
    // The answer sits beside the button, not in a popup.
    expect(screen.getByRole("status")).toHaveTextContent("Description and keyword filled in. Save to keep them.");
    // The result says it; no standing sentence explains the button beforehand.
    expect(document.body).not.toHaveTextContent(/Apply copies/);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Meta description")).toHaveValue("Better description");
    expect(screen.getByLabelText("Keyword")).toHaveValue("better keyword");
    expect(title).toHaveValue(basePost.title);
    expect(fetch.mock.calls.filter(([, options]) => options?.method === "PUT")).toEqual([]);
  });

  it.each([null, { parse_error: true, suggested_meta: "Broken" }])("stays hidden without usable suggestions (%j)", async (value) => {
    await openEditor({ ...basePost, optimization_suggestions: value });
    expect(screen.queryByRole("button", { name: /^Apply/ })).not.toBeInTheDocument();
  });
});

describe("Publish panel actions", () => {
  const PR = { astro_branch_name: "b-1", astro_pr_number: 7, astro_preview_url: "https://preview.invalid/p" };
  const LIVE = { status: "published", astro_live_url: "https://www.wavespestcontrol.invalid/synthetic/" };
  const PANEL = /preview|Refresh|Go live|Remove from site|Retry|Unpublish|Share/i;
  const posts = () =>
    fetch.mock.calls.filter(([, options]) => options?.method === "POST").map(([url]) => String(url).split("/").at(-1))
      .filter((name) => name.endsWith("-astro"));

  it.each([
    ["draft", {}, ["Create preview"], null],
    ["pr_open", PR, ["Refresh status", "Go live"], "Open preview"],
    ["build_failed", PR, ["Refresh status", "Retry"], "Open preview"],
    ["merged", LIVE, [/^Refresh/, "Preview update", "Unpublish"], "Expected live URL"],
    ["live", LIVE, ["Preview update", "Unpublish", "Share to social"], "View live"],
    ["unpublish_pending", PR, ["Refresh status", "Remove from site"], null],
    ["publish_failed", {}, ["Retry"], null],
  ])("%s offers only its own actions", async (status, fields, buttons, link) => {
    await openEditor({ ...basePost, ...fields, astro_status: status });
    const shown = screen.getAllByRole("button").map((node) => node.textContent.trim()).filter((name) => PANEL.test(name));
    expect(shown).toEqual(buttons.map((name) => (name instanceof RegExp ? expect.stringMatching(name) : name)));
    const links = screen.queryAllByRole("link").map((node) => node.textContent.trim());
    expect(links).toEqual(link ? [link] : []);
  });

  // The posts brought over from the old site are published but never went through
  // this pipeline. The card must not call one a draft, and publishing it is an update.
  it.each([[undefined], [null], ["draft"]])("a published post with no pipeline state (%s) reads Published and offers the update", async (astroStatus) => {
    routes["PUT /api/admin/content/blog/post-17"] = () => json({ post: { ...basePost, status: "published" } });
    routes["POST /api/admin/content/blog/post-17/publish-astro"] = () => json({ pr_number: 9, branch: "b-9", preview_url: "https://preview.invalid/9" });
    await openEditor({ ...basePost, status: "published", astro_status: astroStatus });
    expect(screen.getAllByText("Published")).toHaveLength(2);
    expect(screen.queryByText("Draft")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create preview" })).not.toBeInTheDocument();
    // Same handler as before: it saves, then opens the preview.
    fireEvent.click(screen.getByRole("button", { name: "Preview update" }));
    await waitFor(() => expect(posts()).toEqual(["publish-astro"]));
  });

  it("prints no PR number or branch name, and a lone action fills the phone row", async () => {
    await openEditor({ ...basePost, ...PR, astro_status: "build_failed" });
    expect(document.body).not.toHaveTextContent(/PR #7|b-1/);
    cleanup();
    await openEditor(basePost);
    for (const name of ["Create preview", "Save"]) expect(screen.getByRole("button", { name })).toHaveClass("max-md:flex-1");
  });

  it.each([
    ["Go live", { ...PR, astro_status: "pr_open" }, /go live on wavespestcontrol.com/, "Publish post", "merge-astro"],
    ["Unpublish", { ...LIVE, astro_status: "live" }, /take this post offline/, "Open removal PR", "unpublish-astro"],
  ])("%s sends nothing until staff confirm", async (button, fields, question, confirm, endpoint) => {
    await openEditor({ ...basePost, ...fields });
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(screen.getByRole("dialog")).toHaveTextContent(question);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(posts()).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: button }));
    fireEvent.click(screen.getByRole("button", { name: confirm }));
    await waitFor(() => expect(posts()).toEqual([endpoint]));
  });
});

describe("Remove from site shows the draft it left (BLOG-07)", () => {
  it("asks about removal and applies the row the server returns", async () => {
    const removing = {
      ...basePost,
      status: "published",
      astro_status: "unpublish_pending",
      astro_pr_number: 9,
      astro_branch_name: "revert-1",
      astro_live_url: "https://www.wavespestcontrol.invalid/old/",
    };
    routes["POST /api/admin/content/blog/post-17/merge-astro"] = () =>
      json({
        success: true,
        merged: true,
        unpublished: true,
        live_url: null,
        post: {
          ...removing,
          status: "draft",
          astro_status: "draft",
          astro_pr_number: null,
          astro_branch_name: null,
          astro_live_url: null,
        },
      });
    await openEditor(removing);
    fireEvent.click(screen.getByRole("button", { name: "Remove from site" }));
    expect(screen.getByRole("dialog")).toHaveTextContent(/removal PR/);
    fireEvent.click(screen.getByRole("button", { name: "Remove post" }));

    await screen.findByRole("button", { name: "Create preview" });
    expect(screen.queryByText(/Live build in progress/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /view live/i })).not.toBeInTheDocument();
  });
});

describe("Remove from site without the row in the response", () => {
  it("still shows the draft a removal leaves", async () => {
    routes["POST /api/admin/content/blog/post-17/merge-astro"] = () =>
      json({ success: true, merged: true, unpublished: true, live_url: null, post: null });
    await openEditor({
      ...basePost,
      status: "published",
      astro_status: "unpublish_pending",
      astro_pr_number: 9,
      astro_branch_name: "revert-1",
      astro_live_url: "https://www.wavespestcontrol.invalid/old/",
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove from site" }));
    expect(screen.getByRole("dialog")).toHaveTextContent(/removal PR/);
    fireEvent.click(screen.getByRole("button", { name: "Remove post" }));
    await screen.findByRole("button", { name: "Create preview" });
    expect(screen.queryByText(/Live build in progress/i)).not.toBeInTheDocument();
  });
});

describe("Save Draft says where an edit stops (BLOG-01)", () => {
  it("names the open preview and the live page", async () => {
    await openEditor({ ...basePost, astro_status: "pr_open", astro_branch_name: "b-1", astro_pr_number: 7 });
    expect(
      screen.getByText("Saved edits do not update this preview. Go live publishes the preview as it is."),
    ).toBeInTheDocument();
    cleanup();

    await openEditor({ ...basePost, status: "published", astro_status: "live" });
    expect(
      screen.getByText(/Saved edits stay in the portal until you click Preview update\./),
    ).toBeInTheDocument();
  });

  it("stays quiet on a plain draft", async () => {
    await openEditor(basePost);
    expect(screen.queryByText(/Saved edits do not/)).not.toBeInTheDocument();
  });
});

describe("Posts list (BLOG-08, BLOG-12)", () => {
  it("Search stays mounted and focused while results load", async () => {
    let release;
    routes["GET /api/admin/content/blog"] = (parsed) =>
      parsed.searchParams.get("search")
        ? new Promise((resolve) => {
            release = () => resolve(json({ posts: [], counts: {}, total: 0 }));
          })
        : json({ posts: [basePost], counts: {}, total: 1 });
    render(
      <MemoryRouter initialEntries={["/admin/blog?status=draft"]}>
        <BlogPage />
      </MemoryRouter>,
    );
    await screen.findByText("Synthetic termite guide");

    const search = screen.getByRole("searchbox", { name: "Search posts" });
    search.focus();
    fireEvent.change(search, { target: { value: "t" } });
    // The rows of the search before stay in place, locked, until this one has answered.
    expect(screen.getByText("Synthetic termite guide").closest("[data-held]")).not.toBeNull();
    expect(screen.getByRole("searchbox", { name: "Search posts" })).toBe(search);
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "termite" } });
    expect(search).toHaveValue("termite");
    await act(async () => release());
    expect(await screen.findByText("No posts found")).toBeInTheDocument();
    expect(screen.queryByText("Synthetic termite guide")).toBeNull();
  });

  it("each post is a button with its title, town and day: no topic, keyword, word count or score", async () => {
    routes["GET /api/admin/content/blog"] = () =>
      json({
        posts: [{ ...basePost, tag: "Termites", city: "Sarasota", keyword: "swarmers", word_count: 900, seo_score: 38, publish_date: "2026-07-15T00:00:00.000Z" }],
        counts: {},
        total: 1,
      });
    render(
      <MemoryRouter initialEntries={["/admin/blog?status=draft"]}>
        <BlogPage />
      </MemoryRouter>,
    );
    const row = await screen.findByRole("button", { name: /Synthetic termite guide/ });
    expect([...row.querySelectorAll("span span span")].map((node) => node.textContent)).toEqual(["Sarasota", "Jul 15, 2026"]);
    expect(row).not.toHaveTextContent(/SEO|Termites|swarmers|900 words/);
    // The count sits under the list, where the page buttons go.
    const count = screen.getByText("1 post");
    expect(row.compareDocumentPosition(count) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("pages by offset and shows the range of the total", async () => {
    routes["GET /api/admin/content/blog"] = (parsed) =>
      json({
        posts: [{ ...basePost, id: `p-${parsed.searchParams.get("offset") || 0}` }],
        counts: {},
        total: 450,
      });
    render(
      <MemoryRouter initialEntries={["/admin/blog?status=draft"]}>
        <BlogPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText("1–1 of 450 posts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("2–2 of 450 posts")).toBeInTheDocument();
    expect(
      fetch.mock.calls.some(([url]) =>
        /\/admin\/content\/blog\?status=draft&limit=200&offset=1(&|$)/.test(String(url)),
      ),
    ).toBe(true);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search posts" }), {
      target: { value: "ant" },
    });
    await waitFor(() =>
      expect(String(fetch.mock.calls.at(-1)[0])).not.toMatch(/offset=/),
    );
  });
});
