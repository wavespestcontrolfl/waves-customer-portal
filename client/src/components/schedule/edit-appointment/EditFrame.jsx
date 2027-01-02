// admin-ui-standard: v1
// The frame of Edit appointment: the bar at the top, the tabs that jump to a section, and the buttons.
import { useEffect, useRef, useState } from 'react';
import { Button, CloseButton, Tab, TabList, Tabs, UiSurface } from '../../ui';

const SECTIONS = [['services', 'Services'], ['location', 'Address'], ['time', 'Time'], ['notes', 'Notes']];
const ENDED = new Set(['cancelled', 'canceled', 'no_show']);
const CANNOT_COMPLETE = new Set(['completed', 'cancelled', 'canceled', 'skipped', 'no_show']);

const headingOf = (pane, key) => pane.querySelector(`[data-editor-section="${key}"]`);

// The last section whose heading has reached the bar.
function sectionInView(header) {
  const line = header.getBoundingClientRect().bottom + 24;
  const reached = SECTIONS.filter(([key]) => headingOf(header.parentElement, key)?.getBoundingClientRect().top <= line);
  return (reached.at(-1) || SECTIONS[0])[0];
}

function SectionTabs() {
  const anchor = useRef(null);
  const [current, setCurrent] = useState(SECTIONS[0][0]);
  useEffect(() => {
    const header = anchor.current.closest('[data-editor-header]');
    const pane = header.parentElement;
    const follow = () => setCurrent(sectionInView(header));
    pane.addEventListener('scroll', follow, { passive: true });
    return () => pane.removeEventListener('scroll', follow);
  }, []);
  const jump = (key) => {
    const header = anchor.current.closest('[data-editor-header]');
    const heading = headingOf(header.parentElement, key);
    setCurrent(key);
    if (!heading) return null;
    header.parentElement.scrollTop += heading.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 12;
    return heading;
  };
  // A tap also moves the focus to the heading. The arrow keys keep it on the tabs.
  return (
    <div ref={anchor}>
      <Tabs value={current} onValueChange={jump}>
        <TabList aria-label="Appointment sections" className="border-b-0">
          {SECTIONS.map(([key, label]) => (
            <Tab key={key} value={key} className="flex-1" onClick={() => jump(key)?.focus({ preventScroll: true })}>{label}</Tab>
          ))}
        </TabList>
      </Tabs>
    </div>
  );
}

// A window that opens on top returns the focus to the button that opened it.
const focused = (run) => (event) => {
  event.currentTarget.focus({ preventScroll: true });
  return run();
};

export function CancelAppointmentButton({ onCancel, saving, className }) {
  return <Button variant="ghost" className={className} disabled={saving} onClick={focused(onCancel)}>Cancel appointment</Button>;
}

// `busy`: a save or a new payer is on its way. `hold`: what stops each save.
function EditActions({ service, saving, busy, hold, onSave, onTakePayment, onComplete, confirmLeave, className }) {
  const finish = async () => {
    if (await confirmLeave()) onComplete(service);
  };
  return (
    <>
      <Button className={className} disabled={busy || hold.payment} onClick={onTakePayment}>{saving ? 'Saving…' : 'Save & take payment'}</Button>
      <Button className={className} disabled={busy || hold.save} onClick={onSave}>{saving ? 'Saving…' : 'Save'}</Button>
      {onComplete && !CANNOT_COMPLETE.has(String(service.status || '')) && (
        <Button className={className} disabled={busy} onClick={focused(finish)}>Complete visit</Button>
      )}
    </>
  );
}

export function EditHeader({ isMobile, statusLabel, customerName, badge, onClose, onCancel, actions }) {
  const { service, saving, busy } = actions;
  return (
    <UiSurface
      data-editor-header=""
      className={`sticky top-0 z-[3] border-b border-hairline border-zinc-200 bg-white px-4 pt-[calc(12px+env(safe-area-inset-top,0px))] ${isMobile ? '' : 'flex items-center gap-4 pb-3'}`}
    >
      <div className="flex min-w-0 flex-1 items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="edit-appointment-title" className="m-0 text-20 font-semibold text-ink-primary">Edit appointment</h2>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 text-14 text-ink-primary">
            <span data-testid="edit-appointment-status" className={`font-medium ${ENDED.has(service.status) ? 'text-alert-fg' : 'text-ink-secondary'}`}>{statusLabel}</span>
            <span className="min-w-0 [overflow-wrap:anywhere]">{customerName}</span>
            {badge}
          </div>
        </div>
        {isMobile && <CloseButton disabled={busy} onClick={onClose} />}
      </div>
      {isMobile ? <SectionTabs /> : (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {onCancel && <CancelAppointmentButton onCancel={onCancel} saving={saving} />}
          <EditActions {...actions} />
          <CloseButton disabled={busy} onClick={onClose} />
        </div>
      )}
    </UiSurface>
  );
}

export function EditBottomBar({ actions }) {
  return (
    <UiSurface
      data-testid="edit-mobile-bottom-bar"
      className="u-scroll-strip sticky bottom-0 z-[3] flex gap-2 border-t border-hairline border-zinc-200 bg-white px-4 pt-3 pb-[calc(12px+env(safe-area-inset-bottom,0px))]"
    >
      <EditActions {...actions} className="min-w-max flex-1 whitespace-nowrap !px-2.5 -outline-offset-2" />
    </UiSurface>
  );
}
