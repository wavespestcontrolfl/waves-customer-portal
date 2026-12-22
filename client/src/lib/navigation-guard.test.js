// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmLeaveIfGuarded, installHistoryGuard, registerHistoryGuard, registerLeaveGuard } from './navigation-guard';

describe('navigation-guard', () => {
  const unregisterAll = [];
  afterEach(() => {
    while (unregisterAll.length) unregisterAll.pop()();
  });

  it('proceeds with no registered guard', () => {
    expect(confirmLeaveIfGuarded()).toBe(true);
  });

  it('proceeds when the registered guard has nothing at stake', () => {
    unregisterAll.push(registerLeaveGuard(() => true));
    expect(confirmLeaveIfGuarded()).toBe(true);
  });

  it('blocks when a registered guard declines', () => {
    unregisterAll.push(registerLeaveGuard(() => false));
    expect(confirmLeaveIfGuarded()).toBe(false);
  });

  it('keeps a newer guard when an older one unregisters late', () => {
    const newer = vi.fn(() => false);
    const unregisterOlder = registerLeaveGuard(() => true);
    unregisterAll.push(registerLeaveGuard(newer));
    unregisterOlder();
    expect(confirmLeaveIfGuarded()).toBe(false);
    expect(newer).toHaveBeenCalled();
  });

  it('stops unregistering from being asked again', () => {
    const confirmLeave = vi.fn(() => false);
    const unregister = registerLeaveGuard(confirmLeave);
    unregister();
    expect(confirmLeaveIfGuarded()).toBe(true);
    expect(confirmLeave).not.toHaveBeenCalled();
  });

  it('supports multiple concurrent mounted guards without overwriting each other', () => {
    const first = vi.fn(() => false);
    const second = vi.fn(() => true);
    unregisterAll.push(registerLeaveGuard(first));
    unregisterAll.push(registerLeaveGuard(second));
    expect(confirmLeaveIfGuarded()).toBe(false);
    expect(first).toHaveBeenCalledTimes(1);
  });

  // A listener added later stands for React Router's: it must see neither a refused move nor the step that undoes it.
  it('keeps a refused Back or Forward, and the step that undoes it, from listeners added later', () => {
    installHistoryGuard();
    const router = vi.fn();
    window.addEventListener('popstate', router);
    const go = vi.spyOn(window.history, 'go').mockImplementation(() => {});
    const guard = vi.fn((event) => (event.state.idx === 1 ? 1 : 0));
    unregisterAll.push(registerHistoryGuard(guard));
    const pop = (idx) => window.dispatchEvent(new PopStateEvent('popstate', { state: { idx } }));

    pop(1);
    expect(go).toHaveBeenCalledWith(1);
    pop(2);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(router).not.toHaveBeenCalled();
    pop(3);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(router).toHaveBeenCalledTimes(1);
    window.removeEventListener('popstate', router);
    go.mockRestore();
  });

  it('keeps the hash change of a refused move from the page, and lets the next one through', () => {
    installHistoryGuard();
    const page = vi.fn();
    window.addEventListener('hashchange', page);
    const go = vi.spyOn(window.history, 'go').mockImplementation(() => {});
    unregisterAll.push(registerHistoryGuard((event) => (event.state.idx === 1 ? 1 : 0)));
    const pop = (idx) => window.dispatchEvent(new PopStateEvent('popstate', { state: { idx } }));
    const hash = () => window.dispatchEvent(new Event('hashchange'));

    pop(1);
    hash();
    expect(page).not.toHaveBeenCalled();
    pop(2);
    hash();
    expect(page).toHaveBeenCalledTimes(1);
    window.removeEventListener('hashchange', page);
    go.mockRestore();
  });

});
