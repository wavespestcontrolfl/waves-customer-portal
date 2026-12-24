// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useReferralSettings } from "./useReferralSettings";

afterEach(cleanup);

const SAVED = { referrer_reward_cents: 2500, referee_discount_cents: 2500, step2_annual_credit_cap: 10, program_active: true };
const held = () => {
  let release;
  const answer = new Promise((resolve) => { release = resolve; });
  return { answer, release };
};
// `request` answers a read with the saved row and a save with whatever `put` returns.
function mount({ open = true, get = () => Promise.resolve({ settings: SAVED }), put = (body) => Promise.resolve({ settings: { ...SAVED, ...body } }) } = {}) {
  const request = vi.fn((path, opts) => (opts ? put(JSON.parse(opts.body)) : get()));
  const flash = vi.fn();
  const onSaved = vi.fn();
  const view = renderHook((props) => useReferralSettings({ request, flash, onSaved, ...props }), { initialProps: { open } });
  const saves = () => request.mock.calls.filter(([, opts]) => opts).map(([, opts]) => JSON.parse(opts.body));
  return { ...view, request, flash, onSaved, saves };
}
const ready = (result) => waitFor(() => expect(result.current.settings).toEqual(SAVED));
const edit = (result, changes) => act(() => result.current.onDraft({ ...result.current.settings, ...changes }));

describe("useReferralSettings", () => {
  it("reads when the tab opens, and not before", async () => {
    const { result, request, rerender } = mount({ open: false });
    expect(request).not.toHaveBeenCalled();
    rerender({ open: true });
    await ready(result);
    expect(request).toHaveBeenCalledTimes(1);
    rerender({ open: false });
    rerender({ open: true });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("the first answer stays: a second read that lands late does not swap the values under an edit", async () => {
    const first = held();
    const second = held();
    const answers = [first.answer, second.answer];
    const { result, rerender } = mount({ get: () => answers.shift() });
    rerender({ open: false });
    rerender({ open: true }); // asked twice before either answer
    await act(async () => { first.release({ settings: SAVED }); });
    edit(result, { referrer_reward_cents: 3000 });
    await act(async () => { second.release({ settings: { ...SAVED, referrer_reward_cents: 100 } }); });
    expect(result.current.settings).toEqual(SAVED);
    expect(result.current.draft.referrer_reward_cents).toBe(3000);
  });

  it("a failed read is told apart, and Retry reads again", async () => {
    const answers = [Promise.reject(new Error("down")), Promise.resolve({ settings: SAVED, step2: true })];
    const { result } = mount({ get: () => answers.shift() });
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.settings).toBeNull();
    act(() => result.current.onRetry());
    await ready(result);
    expect(result.current.failed).toBe(false);
    expect(result.current.step2).toBe(true);
  });

  it("saves only what changed, then shows the answer and rereads the page", async () => {
    const { result, saves, flash, onSaved } = mount();
    await ready(result);
    edit(result, { referrer_reward_cents: 3000 });
    await act(() => result.current.onSave());
    expect(saves()).toEqual([{ referrer_reward_cents: 3000 }]);
    expect(result.current.settings).toEqual({ ...SAVED, referrer_reward_cents: 3000 });
    expect(result.current.draft).toBeNull();
    expect(flash).toHaveBeenCalledWith("Settings saved");
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("an emptied box is refused: nothing is sent and the edit stays open", async () => {
    const { result, saves, flash } = mount();
    await ready(result);
    edit(result, { referrer_reward_cents: null });
    await act(() => result.current.onSave());
    expect(saves()).toEqual([]);
    expect(flash).toHaveBeenCalledWith("A box is empty. Fill it in, or tap Cancel.", true);
    expect(result.current.draft.referrer_reward_cents).toBeNull();
  });

  it("Save with nothing changed closes the edit and sends nothing", async () => {
    const { result, saves, flash } = mount();
    await ready(result);
    edit(result, {});
    await act(() => result.current.onSave());
    expect(saves()).toEqual([]);
    expect(flash).not.toHaveBeenCalled();
    expect(result.current.draft).toBeNull();
  });

  it("two taps send one save, and saving shows while it is out", async () => {
    const out = held();
    const { result, saves } = mount({ put: () => out.answer });
    await ready(result);
    edit(result, { step2_annual_credit_cap: 12 });
    let first;
    act(() => { first = result.current.onSave(); });
    act(() => { result.current.onSave(); });
    expect(result.current.saving).toBe(true);
    expect(saves()).toHaveLength(1);
    await act(async () => { out.release({ settings: { ...SAVED, step2_annual_credit_cap: 12 } }); await first; });
    expect(result.current.saving).toBe(false);
    expect(result.current.settings.step2_annual_credit_cap).toBe(12);
  });

  it("a refused save keeps the edit and its words, and can be sent again", async () => {
    // Each answer is made when it is asked for: a rejection made up front counts as unhandled.
    const answers = [() => Promise.reject(new Error("Reward is too high")), () => Promise.resolve({ settings: { ...SAVED, referrer_reward_cents: 3000 } })];
    const { result, saves, flash, onSaved } = mount({ put: () => answers.shift()() });
    await ready(result);
    edit(result, { referrer_reward_cents: 3000 });
    await act(() => result.current.onSave());
    expect(flash).toHaveBeenCalledWith("Reward is too high", true);
    expect(result.current.draft.referrer_reward_cents).toBe(3000);
    expect(result.current.saving).toBe(false);
    expect(onSaved).not.toHaveBeenCalled();
    await act(() => result.current.onSave());
    expect(saves()).toHaveLength(2);
    expect(result.current.draft).toBeNull();
  });
});
