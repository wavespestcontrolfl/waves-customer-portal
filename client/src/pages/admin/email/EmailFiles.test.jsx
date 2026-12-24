// @vitest-environment jsdom
// Files on a reply or a new email: picked, uploaded, kept with the draft, and sent.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const adminFetch = vi.fn();
vi.mock("./emailApi", () => ({ adminFetch: (...args) => adminFetch(...args) }));
// jsdom has no canvas: this stands in for the shared photo encoder.
const encoded = vi.hoisted(() => ({ size: 400e3, fail: false }));
vi.mock("../../../utils/imageCompression", async (original) => {
  const real = await original();
  const encodeJpegFile = async (photo) => (encoded.fail ? null
    : Object.defineProperty(new File(["x"], photo.name.replace(/\.[^.]+$/, ".jpg"), { type: "image/jpeg" }), "size", { value: encoded.size }));
  return { ...real, encodeJpegFile, shrinkServicePhotoFile: (photo, options) => real.shrinkServicePhotoFile(photo, { ...options, encodeImage: encodeJpegFile }) };
});

import { EMPTY_COMPOSE, clearEmailDrafts, loadEmailDrafts } from "../../../lib/emailDrafts";
import MessageEditor from "./MessageEditor";
import useEmailEditor from "./useEmailEditor";

// Leaving the page sends a held email at once, as at the end of the undo wait.
const skipUndo = () => window.dispatchEvent(new Event("pagehide"));

const email = { id: "e1", gmail_thread_id: "t1", from_address: "pat@example.com", subject: "Quote" };
const stored = { id: "f1", name: "plan.pdf", size: 2048 };
const reply = (status, body) => ({ ok: status < 300, status, json: () => Promise.resolve(body) });
let editor, uploads;
function Screen({ replyId }) {
  editor = useEmailEditor("u1");
  return <MessageEditor active text="" setText={() => {}} onInsertLink={() => {}} editor={editor} replyId={replyId} aria-label="Reply" />;
}
const edit = (change) => act(async () => { await change(); });
const file = (name = "plan.pdf", size = 2048) => Object.defineProperty(new File(["x"], name), "size", { value: size });
const pick = (...files) => edit(() => fireEvent.change(document.querySelector("input[type=file]"), { target: { files } }));
const finish = (index, answer) => edit(() => uploads[index].resolve(answer));
const sent = (path) => JSON.parse(adminFetch.mock.calls.find(([url]) => url.endsWith(`/email/${path}`))[1].body);

beforeEach(() => {
  clearEmailDrafts(); sessionStorage.clear(); uploads = [];
  adminFetch.mockImplementation((url, options) => (/\/files(\/video)?$/.test(url)
    ? new Promise((resolve) => uploads.push({ url, resolve, options }))
    : Promise.resolve(reply(200, { success: true, messageId: "m1" }))));
});
afterEach(() => { cleanup(); adminFetch.mockReset(); });

it("a picked file uploads, shows its size, goes with the reply, and shows in the conversation", async () => {
  render(<Screen replyId="e1" />);
  await pick(file());
  expect(screen.getByText("Attaching…")).toBeTruthy();
  expect(uploads[0].options.body.get("file").name).toBe("plan.pdf");
  await finish(0, reply(201, { file: stored }));
  expect(screen.getByText("(2 KB)")).toBeTruthy();
  let shown;
  await edit(() => editor.setReplyDraft("e1", "Here it is."));
  await edit(() => skipUndo(editor.handleReply(email, async (_, row) => { shown = row; })));
  expect(sent("send")).toMatchObject({ body: "Here it is.", fileIds: ["f1"] });
  expect(shown.attachments).toEqual([{ id: "f1", filename: "plan.pdf", size_bytes: 2048 }]);
  expect(screen.queryByRole("list")).toBeNull();
});

it("several files keep the order picked, and one removed while it waits is never uploaded", async () => {
  render(<Screen />);
  await pick(file("a.pdf"), file("b.pdf"), file("c.pdf"));
  await edit(() => fireEvent.click(screen.getByRole("button", { name: "Remove b.pdf" })));
  await finish(0, reply(201, { file: { ...stored, id: "a", name: "a.pdf" } }));
  await finish(1, reply(201, { file: { ...stored, id: "c", name: "c.pdf" } }));
  expect(uploads).toHaveLength(2);
  expect(editor.composeForm.files.map(({ id }) => id)).toEqual(["a", "c"]);
});

it("a refused file says why and holds the send until it is dismissed", async () => {
  render(<Screen replyId="e1" />);
  await pick(file("setup.exe"));
  await finish(0, reply(415, { error: "Gmail does not send this type of file." }));
  expect(screen.getByRole("alert").textContent).toBe("Not attached: setup.exe. Gmail does not send this type of file.");
  expect(editor.uploadsOf("e1")).toHaveLength(1);
  await edit(() => fireEvent.click(screen.getByRole("button", { name: "Remove setup.exe" })));
  expect(editor.uploadsOf("e1")).toHaveLength(0);
});

it("a file that would pass the limit is refused before it uploads, and the ones that fit stay", async () => {
  render(<Screen />);
  await pick(file("a.zip", 10e6), file("b.zip", 10e6), file("c.pdf"));
  await finish(0, reply(201, { file: { id: "a", name: "a.zip", size: 10e6 } }));
  expect(screen.getByRole("alert").textContent).toBe("Not attached: b.zip. Attachments can add up to 18 MB at most.");
  expect(uploads.map(({ options }) => options.body.get("file").name)).toEqual(["a.zip", "c.pdf"]);
});

it("two picks in a row share one limit", async () => {
  render(<Screen />);
  await pick(file("a.zip", 10e6));
  await pick(file("b.zip", 10e6));
  await finish(0, reply(201, { file: { ...stored, size: 10e6 } }));
  expect(screen.getByRole("alert").textContent).toContain("Not attached: b.zip.");
  expect(uploads).toHaveLength(1);
});

// jsdom cannot read a slice's bytes, which the shared code does to leave an animated PNG alone.
const photo = (name, size, type) => Object.defineProperties(new File(["x"], name, { type }), {
  size: { value: size }, slice: { value: () => ({ arrayBuffer: async () => new Uint8Array(8).buffer }) },
});
it.each([
  ["a JPEG", "patio.jpg", "image/jpeg"], ["a screenshot", "patio.png", "image/png"], ["an iPhone HEIC photo", "patio.heic", "image/heic"],
])("%s is made smaller before it uploads, and the list says so", async (_, name, type) => {
  render(<Screen replyId="e1" />);
  await pick(photo(name, 5 * 1024 * 1024, type));
  expect(uploads[0].options.body.get("file").name).toBe("patio.jpg");
  await finish(0, reply(201, { file: { id: "p1", name: "patio.jpg", size: 400e3 } }));
  expect(screen.getByText("(391 KB, was 5.0 MB)")).toBeTruthy();
});

it("photos too big together fit once they are smaller", async () => {
  render(<Screen />);
  await pick(...["1.jpg", "2.jpg", "3.jpg", "4.jpg"].map((name) => photo(name, 6e6, "image/jpeg")));
  for (const id of [0, 1, 2, 3]) await finish(id, reply(201, { file: { id: `p${id}`, name: `${id + 1}.jpg`, size: 400e3 } }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(editor.composeForm.files).toHaveLength(4);
});

it.each([
  ["a small photo", photo("logo.jpg", 90e3, "image/jpeg")],
  ["a document", photo("plan.pdf", 5e6, "application/pdf")],
  ["a photo this browser cannot open", photo("patio.heic", 5e6, "image/heic"), true],
])("%s goes as it is", async (_, original, fail = false) => {
  encoded.fail = fail;
  render(<Screen />);
  await pick(original);
  encoded.fail = false;
  expect(uploads[0].options.body.get("file").name).toBe(original.name);
  await finish(0, reply(201, { file: { id: "o1", name: original.name, size: original.size } }));
  expect(editor.composeForm.files).toEqual([{ id: "o1", name: original.name, size: original.size }]);
});

it("a big video goes up in parts, comes back smaller, and leaves room for what is already attached", async () => {
  render(<Screen replyId="e1" />);
  await pick(file("plan.pdf", 8e6), file("clip.MOV", 40e6));
  await finish(0, reply(201, { file: { ...stored, size: 8e6 } }));
  expect(screen.getByText("Making the video smaller…")).toBeTruthy();
  for (const index of [1, 2, 3]) await finish(index, reply(201, { file: { id: `part${index}`, name: "clip.MOV", size: 1 } }));
  expect(uploads[4].url).toMatch(/files\/video$/);
  expect(JSON.parse(uploads[4].options.body)).toEqual({ parts: ["part1", "part2", "part3"], name: "clip.MOV", room: 18 * 1024 * 1024 - 8e6 });
  await finish(4, reply(200, { file: { id: "v1", name: "clip.mp4", size: 5 * 1024 * 1024 } }));
  expect(screen.getByText("(5.0 MB, was 38.1 MB)")).toBeTruthy();
  await edit(() => editor.setReplyDraft("e1", "Here"));
  await edit(() => skipUndo(editor.handleReply(email, async () => {})));
  expect(sent("send").fileIds).toEqual(["f1", "v1"]);
});

it("a file picked while a video is made smaller waits, then gets only the room the video left", async () => {
  render(<Screen replyId="e1" />);
  await pick(file("clip.mov", 5e6));
  await finish(0, reply(201, { file: { id: "part1", name: "clip.mov", size: 1 } }));
  await pick(file("plan.pdf", 10e6));
  expect(uploads).toHaveLength(2);
  await finish(1, reply(200, { file: { id: "v1", name: "clip.mp4", size: 10e6 } }));
  expect(uploads).toHaveLength(2);
  expect(screen.getByRole("alert").textContent).toMatch(/plan.pdf. Attachments can add up to 18 MB/);
  expect(editor.filesOf("e1").map(({ id }) => id)).toEqual(["v1"]);
});

it("a video refused or cut off says why, and one over the limit never uploads", async () => {
  render(<Screen replyId="e1" />);
  await pick(file("long.mp4", 5e6));
  await finish(0, reply(201, { file: { id: "part1", name: "long.mp4", size: 1 } }));
  await finish(1, reply(200, { error: "This video is too long to email." }));
  expect(screen.getByRole("alert").textContent).toMatch(/long.mp4. This video is too long/);
  await pick(file("cut.mp4", 20e6));
  await finish(2, reply(502, null));
  expect(uploads).toHaveLength(3);
  await pick(file("huge.mov", 400e6));
  expect(uploads).toHaveLength(3);
  expect(screen.getByText(/A video can be up to 320.0 MB/)).toBeTruthy();
});

it("a reload keeps the files, and removing Cc and Bcc keeps them too", async () => {
  render(<Screen replyId="e1" />);
  await pick(file());
  await finish(0, reply(201, { file: stored }));
  await edit(() => editor.setReplyCopies("e1", { cc: "sam@example.com", bcc: "" }));
  await edit(() => editor.setReplyCopies("e1", null));
  const saved = sessionStorage.getItem("waves_admin_email_drafts_v1");
  clearEmailDrafts();
  sessionStorage.setItem("waves_admin_email_drafts_v1", saved);
  expect(loadEmailDrafts("u1").drafts.copies.e1).toEqual({ files: [stored] });
});

it.each([
  ["reply", "e1", () => editor.setReplyDraft("e1", "", null)],
  ["new email", undefined, () => editor.setComposeForm(() => EMPTY_COMPOSE)],
])("a file still uploading does not land on a %s after it is discarded", async (kind, replyId, discard) => {
  render(<Screen replyId={replyId} />);
  await pick(file());
  await edit(discard);
  expect(uploads[0].options.signal.aborted).toBe(true);
  await finish(0, reply(201, { file: stored }));
  expect(editor.filesOf(replyId)).toEqual([]);
});

it.each([
  ["a scheduled email taken back", undefined, () => expect(editor.restoreScheduledDraft({ to: "sam@example.com", subject: "Plan", draftText: "Here" })).toBe(false)],
  ["a scheduled reply taken back", "e1", () => expect(editor.restoreScheduledDraft({ replyEmailId: "e1", draftText: "Here" })).toBe(false)],
  ["a forward", undefined, () => editor.openForward({ id: "e9", subject: "Plan" })],
])("a file still uploading never moves to %s", async (_, replyId, open) => {
  render(<Screen replyId={replyId} />);
  await pick(file());
  await edit(open);
  await finish(0, reply(201, { file: stored }));
  expect(replyId ? editor.drafts.replies.e1 || "" : editor.composeForm.subject).toBe("");
  expect(editor.composeForm.forward).toBeUndefined();
  expect(editor.filesOf(replyId)).toEqual([stored]);
});

it.each([
  ["signing out", () => clearEmailDrafts()],
  ["another person signing in", () => { loadEmailDrafts("u2"); }],
])("%s stops an upload, and the files behind it never start", async (_, leave) => {
  render(<Screen />);
  await pick(file("a.pdf"), file("b.pdf"));
  await edit(leave);
  expect(uploads[0].options.signal.aborted).toBe(true);
  await finish(0, reply(201, { file: stored }));
  expect(uploads).toHaveLength(1);
});

it("a file added after an unconfirmed reply stays when that reply is marked as sent", async () => {
  render(<Screen replyId="e1" />);
  await edit(() => editor.setReplyDraft("e1", "Yes."));
  adminFetch.mockImplementationOnce(() => Promise.reject(new Error("offline")));
  await edit(() => skipUndo(editor.handleReply(email, async () => {})));
  await pick(file());
  await finish(0, reply(201, { file: stored }));
  await edit(() => editor.reconcileSend("reply:e1", "sent"));
  expect(editor.filesOf("e1")).toEqual([stored]);
  expect(editor.drafts.replies.e1).toBe("Yes.");
});

const lost = () => Promise.reject(new Error("offline"));
const answers = {
  "sent normally": { path: "/send", go: (id) => (id ? skipUndo(editor.handleReply(email, async () => {})) : skipUndo(editor.handleComposeSend(async () => {}))), answer: { success: true, messageId: "m1" } },
  scheduled: { path: "/schedule", go: (id) => (id ? editor.handleReplySchedule(email, "2027-01-05T09:00") : editor.handleComposeSchedule("2027-01-05T09:00")), answer: { success: true, scheduled: { status: "scheduled" } } },
  "marked as sent": { path: "/send", go: (id) => (id ? skipUndo(editor.handleReply(email, async () => {})) : skipUndo(editor.handleComposeSend(async () => {}))), then: (id) => editor.reconcileSend(id ? "reply:e1" : "compose", "sent") },
  "found under Scheduled": { path: "/schedule", go: (id) => (id ? editor.handleReplySchedule(email, "2027-01-05T09:00") : editor.handleComposeSchedule("2027-01-05T09:00")), then: (id) => editor.confirmScheduleChecked(id), check: { success: true, scheduled: { status: "sent", to: "sam@example.com", subject: "Plan", draftText: "Here" } } },
  "found in Sent": { go: (id) => editor.restoreScheduledDraft({ id: "s1", mayHaveSent: true, replyEmailId: id, to: "sam@example.com", subject: "Plan", draftText: "Here" }), then: (id) => editor.resolveSentCheck(id, true), check: { success: true } },
};
const cases = Object.keys(answers).flatMap((how) => [[how, "e1"], [how, undefined]]);
const textOf = (id) => (id ? editor.drafts.replies.e1 || "" : editor.composeForm.body);

// Runs one way an email leaves, with `meanwhile` after it was submitted and before its draft clears.
async function leave(how, id, meanwhile) {
  const { path, go, then, answer, check } = answers[how];
  let settle;
  adminFetch.mockImplementation((url, options) => {
    if (url.endsWith("/files")) return new Promise((resolve) => uploads.push({ resolve, options }));
    if (/reconcile|sent-check/.test(url)) return Promise.resolve(reply(200, check));
    return then ? lost() : new Promise((resolve) => { settle = () => resolve(reply(200, answer)); });
  });
  render(<Screen replyId={id} />);
  if (path) await edit(() => (id ? editor.setReplyDraft("e1", "Here") : editor.setComposeForm(() => ({ to: "sam@example.com", subject: "Plan", body: "Here" }))));
  let done;
  await edit(() => { done = go(id); });
  await meanwhile();
  await edit(async () => { if (then) await then(id); else { settle(); await done; } });
}

it.each(cases)("a file still uploading keeps the draft of an email %s (reply: %s)", async (how, id) => {
  await leave(how, id, () => pick(file()));
  expect(textOf(id)).toBe("Here");
  await finish(0, reply(201, { file: stored }));
  expect(editor.filesOf(id)).toEqual([stored]);
});

it.each(cases)("a refused file does not keep the draft of an email %s (reply: %s)", async (how, id) => {
  await leave(how, id, () => pick(file("tour.zip", 19 * 1024 * 1024)));
  expect(textOf(id)).toBe("");
  expect(editor.uploadsOf(id)).toEqual([]);
});

it("a scheduled email carries its files and brings them back", async () => {
  render(<Screen />);
  await edit(() => { editor.restoreScheduledDraft({ to: "sam@example.com", subject: "Plan", draftText: "Here", cc: "", bcc: "", files: [stored] }); });
  expect(editor.composeForm).toMatchObject({ files: [stored] });
  await edit(() => editor.handleComposeSchedule("2027-01-05T09:00"));
  expect(sent("schedule")).toMatchObject({ fileIds: ["f1"], draftText: "Here" });
});

it("offers every kind of file, not only photos", () => {
  render(<Screen replyId="e1" />);
  expect(document.querySelector("input[type=file]").accept).toBe("");
});
