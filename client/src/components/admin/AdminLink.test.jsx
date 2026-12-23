// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdminLink from './AdminLink';
import { useUnsavedLeaveGuard } from '../../hooks/useUnsavedLeaveGuard';

const TARGET = '/admin/customers?customerId=c1#top';
const hold = (event) => event.preventDefault();

function Page({ href = TARGET, dirty = false, ...props }) {
  useUnsavedLeaveGuard(dirty);
  return <AdminLink href={href} {...props}>Open</AdminLink>;
}
function open(props) {
  render(<BrowserRouter><Routes>
    <Route path="/admin/alerts" element={<Page {...props} />} />
    <Route path="/admin/customers" element={<div>Customer page</div>} />
  </Routes></BrowserRouter>);
}
// True when the link was left for the browser to follow with a full load.
const click = (init) => {
  let left;
  const see = (event) => { left = !event.defaultPrevented; event.preventDefault(); };
  window.addEventListener('click', see);
  fireEvent.click(screen.getByRole('link', { name: 'Open' }), init);
  window.removeEventListener('click', see);
  return left;
};

describe('AdminLink', () => {
  beforeEach(() => window.history.replaceState(null, '', '/admin/alerts'));
  afterEach(() => { cleanup(); vi.restoreAllMocks(); window.removeEventListener('beforeunload', hold); });

  it('opens another staff page without a reload, with its full address', () => {
    open();
    expect(screen.getByRole('link')).toHaveAttribute('href', TARGET);
    expect(click()).toBe(false);
    expect(screen.getByText('Customer page')).toBeVisible();
    expect(window.location.search + window.location.hash).toBe('?customerId=c1#top');
  });

  it.each([{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }])('leaves a new-tab click to the browser: %o', (init) => {
    open();
    expect(click(init)).toBe(true);
    expect(screen.queryByText('Customer page')).toBeNull();
  });

  it('leaves the click to the browser, and its warning, while the page holds work', () => {
    window.addEventListener('beforeunload', hold);
    open();
    expect(click()).toBe(true);
    expect(screen.queryByText('Customer page')).toBeNull();
  });

  it('stays when the person keeps their unsaved changes', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    open({ dirty: true });
    expect(window.confirm).not.toHaveBeenCalled();
    click();
    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/admin/alerts');
  });

  it('leaves a link to the open page to the browser', () => {
    open({ href: '/admin/alerts?tab=dispatch' });
    expect(click()).toBe(true);
  });

  it("runs the caller's click first and respects its preventDefault", () => {
    const onClick = vi.fn((event) => event.preventDefault());
    open({ onClick });
    click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Customer page')).toBeNull();
  });

  it.each([true, false])("waits for the editor's own question: leave=%s", async (leave) => {
    open({ confirmLeave: () => Promise.resolve(leave) });
    expect(click()).toBe(false);
    await act(async () => {});
    expect(window.location.pathname).toBe(leave ? '/admin/customers' : '/admin/alerts');
  });

  it('is a plain link outside the app router', () => {
    render(<AdminLink href={TARGET}>Open</AdminLink>);
    expect(click()).toBe(true);
  });
});
