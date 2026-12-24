// @vitest-environment jsdom
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from './Dialog';
import { Sheet, SheetBody, SheetFooter, SheetHeader } from './Sheet';

afterEach(() => {
  cleanup();
  document.body.style.overflow = '';
});

describe('shared overlay click boundaries', () => {
  it.each([Dialog, Sheet])('%s keeps internal and backdrop clicks inside its boundary', (Overlay) => {
    const ancestor = vi.fn(), close = vi.fn(), action = vi.fn();
    render(
      <div onClick={ancestor}>
        <Overlay open onClose={close} aria-label="Task" ariaLabel="Task">
          <button onClick={action}>Act</button>
        </Overlay>
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Act' }));
    expect(action).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('dialog', { name: 'Task' }).firstChild);
    expect(close).toHaveBeenCalledTimes(1);
    expect(ancestor).not.toHaveBeenCalled();
  });

  it.each([[Dialog, Sheet], [Sheet, Dialog]])('keeps nested overlay actions, closing and focus scoped to the top overlay', (Parent, Child) => {
    const ancestor = vi.fn();
    function Task() {
      const [open, setOpen] = useState(false);
      return <div onClick={ancestor}>
        <Parent open onClose={ancestor} aria-label="Parent" ariaLabel="Parent">
          <button onClick={() => setOpen(true)}>Open child</button>
          <Child open={open} onClose={() => setOpen(false)} layer={130} aria-label="Child" ariaLabel="Child">
            <button>Child action</button>
          </Child>
        </Parent>
      </div>;
    }
    render(<Task />);
    const trigger = screen.getByRole('button', { name: 'Open child' });
    trigger.focus();
    fireEvent.click(trigger);
    const child = screen.getByRole('dialog', { name: 'Child' });
    fireEvent.click(within(child).getByRole('button', { name: 'Child action' }));
    fireEvent.click(child.firstChild);
    expect(screen.queryByRole('dialog', { name: 'Child' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Parent' })).toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(document.body).toHaveStyle({ overflow: 'hidden' });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Child' })).not.toBeInTheDocument();
    expect(ancestor).not.toHaveBeenCalled();
  });

  it.each([['Dialog', Dialog], ['Sheet', Sheet]])('a closed %s leaves the page scrolling, also before `open` has a value', (_name, Overlay) => {
    render(<Overlay open={undefined} onClose={() => {}}>Details</Overlay>);
    expect(screen.queryByText('Details')).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe('');
  });

  it('lets the page scroll again when a sheet and the popup inside it close together', () => {
    const sheets = (inner) => (
      <Sheet open onClose={() => {}} ariaLabel="Parent">
        <Sheet open={inner} onClose={() => {}} ariaLabel="Child">Details</Sheet>
      </Sheet>
    );
    const { rerender, unmount } = render(sheets(false));
    rerender(sheets(true)); // the inner sheet opens after the outer one did
    expect(document.body).toHaveStyle({ overflow: 'hidden' });
    unmount();
    expect(document.body.style.overflow).toBe('');
  });
});

// A Sheet always fills a phone, so its footer, and a body that ends it, keep the last buttons above
// the bottom 140 px that Safari's toolbar and the tab bar cover (owner 2026-12-21).
describe('Sheet phone bottom space', () => {
  it('gives the footer, and a body that ends the sheet, the space', () => {
    render(
      <Sheet open onClose={() => {}} ariaLabel="Job">
        <SheetBody>Job notes</SheetBody>
        <SheetFooter><button type="button">Done</button></SheetFooter>
      </Sheet>,
    );
    expect(screen.getByRole('button', { name: 'Done' }).closest('.ui-dialog-footer')).toHaveClass('max-md:portrait:pb-[140px]');
    expect(screen.getByText('Job notes')).toHaveClass('max-md:portrait:last:pb-[140px]');
  });
});

// A pull starts on `target`; `scrolled` is how far the body was already scrolled down.
describe('Sheet swipe to close', () => {
  it.each([
    ['closes when pulled down from the body', { swipeToClose: true }, 'Notes', 0, 1],
    ['closes from the header while the body is scrolled down', { swipeToClose: true }, 'Title', 200, 1],
    ['scrolls the body back up first', { swipeToClose: true }, 'Notes', 200, 0],
    ['stays open unless the sheet opted in', {}, 'Notes', 0, 0],
  ])('%s', (_name, props, target, scrolled, closes) => {
    const close = vi.fn();
    render(
      <Sheet open onClose={close} ariaLabel="SOP" {...props}>
        <SheetHeader>Title</SheetHeader>
        <SheetBody>Notes</SheetBody>
      </Sheet>,
    );
    screen.getByText('Notes').scrollTop = scrolled;
    const el = screen.getByText(target);
    const send = (type, touches) => fireEvent(el, createEvent[type](el, { touches }));
    send('touchStart', [{ clientX: 200, clientY: 100 }]);
    send('touchMove', [{ clientX: 200, clientY: 300 }]);
    send('touchEnd', []);
    expect(close).toHaveBeenCalledTimes(closes);
  });

  it('shows the pull bar only on a sheet that can be pulled closed', () => {
    const { rerender } = render(<Sheet open onClose={() => {}} ariaLabel="SOP" swipeToClose>Notes</Sheet>);
    expect(screen.getByTestId('sheet-swipe-bar')).toBeTruthy();
    rerender(<Sheet open onClose={() => {}} ariaLabel="SOP">Notes</Sheet>);
    expect(screen.queryByTestId('sheet-swipe-bar')).toBeNull();
  });
});
