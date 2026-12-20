// @vitest-environment jsdom
/**
 * Terminal-action gating (Codex P1 on #2717): Cancel appointment must only
 * render while the visit is still active — the status route reads the
 * CURRENT row as fromStatus, so offering it on a completed/cancelled visit
 * lets one tap flip a finished (possibly compliance) visit terminal in the
 * other direction. (Mark as no-show was removed 2026-07-31, owner call —
 * misses go through the Quick Move sheet's soft No-show reason; the
 * negative assertion stays so the terminal button never quietly returns.)
 */
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

vi.mock('./MobileCustomerDetailSheet', () => ({
  default: ({ customerId, focusServiceId }) => (
    <div
      data-testid="mobile-customer-detail-sheet"
      data-customer-id={customerId}
      data-focus-service-id={focusServiceId}
    />
  ),
}));
vi.mock('./RainOutSheet', () => ({ default: () => null }));
vi.mock('./EstimateProvenanceCard', () => ({ default: () => null }));
vi.mock('../../hooks/useCustomerCards', () => ({
  useCustomerCards: () => ({ cards: [], loading: false, error: null }),
}));
vi.mock('../../lib/cardHoldCancel', () => ({
  confirmCardHoldFeeChoice: vi.fn(),
}));

import MobileAppointmentDetailSheet from './MobileAppointmentDetailSheet';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';

window.scrollTo = vi.fn();

const baseService = {
  id: 55,
  customerId: 9,
  customerName: 'Test Customer',
  serviceType: 'WDO Inspection',
  scheduledDate: '2026-07-13',
  scheduledTime: '10:00',
  address: '123 Palm Ave',
  monthlyRate: 250,
};

function renderSheet(status) {
  return render(
    <MobileAppointmentDetailSheet
      service={{ ...baseService, status }}
      onClose={() => {}}
    />,
  );
}

function FocusHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setOpen(true);
        }}
      >
        Open appointment
      </button>
      {open && (
        <MobileAppointmentDetailSheet
          service={{ ...baseService, status: 'completed' }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function SiblingBodyLock() {
  useLockBodyScroll(true);
  return null;
}

function StackedOverlayHarness() {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  return (
    <>
      <SiblingBodyLock />
      <MobileAppointmentDetailSheet
        service={{ ...baseService, status: 'completed' }}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

describe('MobileAppointmentDetailSheet modal behavior', () => {
  it('names and contains focus, locks scroll, closes on Escape, and restores its opener', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
    render(<FocusHarness />);
    const opener = screen.getByRole('button', { name: 'Open appointment' });

    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Appointment details' });
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    expect(document.body.style.overflow).toBe('hidden');

    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Appointment details' })).toBeNull());
    expect(document.activeElement).toBe(opener);
    expect(document.body.style.overflow).toBe('');
    vi.unstubAllGlobals();
    cleanup();
  });

  it('keeps a dirty note open on Escape while saving and after a failed save', async () => {
    let resolveNote;
    const noteResponse = new Promise((resolve) => { resolveNote = resolve; });
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PATCH' && String(url).endsWith('/note')) return noteResponse;
      return { ok: true, json: async () => ({}) };
    });
    const alertMock = vi.fn();
    const onClose = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('alert', alertMock);
    render(
      <MobileAppointmentDetailSheet
        service={{ ...baseService, status: 'completed' }}
        onClose={onClose}
      />,
    );

    fireEvent.change(screen.getByRole('textbox', { name: 'Appointment note' }), {
      target: { value: 'Keep this draft' },
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close' }).disabled).toBe(true));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === 'PATCH')).toHaveLength(1);

    await act(async () => {
      resolveNote({ ok: false, json: async () => ({ error: 'offline' }) });
      await noteResponse;
    });
    await waitFor(() => expect(alertMock).toHaveBeenCalledWith('Failed to save note: offline'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Appointment details' })).toBeTruthy();
    vi.unstubAllGlobals();
    cleanup();
  });

  it('restores body scroll styles when Details and an underlying locked overlay close together', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
    vi.stubGlobal('scrollTo', vi.fn());
    Object.assign(document.body.style, {
      position: 'relative',
      top: '3px',
      left: '2px',
      right: '1px',
      width: '90%',
      overflow: 'auto',
    });

    render(<StackedOverlayHarness />);
    expect(document.body.style.position).toBe('fixed');
    expect(document.body.style.overflow).toBe('hidden');
    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Appointment details' })).toBeNull());
    expect(document.body.style.position).toBe('relative');
    expect(document.body.style.top).toBe('3px');
    expect(document.body.style.left).toBe('2px');
    expect(document.body.style.right).toBe('1px');
    expect(document.body.style.width).toBe('90%');
    expect(document.body.style.overflow).toBe('auto');

    document.body.removeAttribute('style');
    vi.unstubAllGlobals();
    cleanup();
  });
});

describe('MobileAppointmentDetailSheet terminal-action gating', () => {
  it('offers Cancel while the visit is active — and never the removed terminal no-show', () => {
    renderSheet('confirmed');
    expect(screen.getByText('Cancel appointment')).toBeTruthy();
    expect(screen.queryByText('Mark as no-show')).toBeNull();
    cleanup();
  });

  it.each(['completed', 'cancelled', 'no_show', 'skipped'])(
    'hides Cancel and No-show for a %s visit',
    (status) => {
      renderSheet(status);
      expect(screen.queryByText('Cancel appointment')).toBeNull();
      expect(screen.queryByText('Mark as no-show')).toBeNull();
      cleanup();
    },
  );
});

describe('MobileAppointmentDetailSheet completion routing', () => {
  it('honors an explicit standard profile when a closed legacy project remains linked', () => {
    render(
      <MobileAppointmentDetailSheet
        service={{
          ...baseService,
          status: 'confirmed',
          completionProfile: { projectBacked: false, requiresProject: false },
          linkedProject: { id: 44, status: 'closed' },
        }}
        onClose={() => {}}
      />,
    );

    const complete = screen.getByRole('button', { name: 'Complete service' });
    expect(complete.disabled).toBe(false);
    cleanup();
  });

  it('opens a no-charge project visit through the project completion route', async () => {
    const onCompleteService = vi.fn();
    const onReviewCheckout = vi.fn();
    render(
      <MobileAppointmentDetailSheet
        service={{
          ...baseService,
          status: 'confirmed',
          monthlyRate: 0,
          servicePrice: 0,
          completionProfile: { projectBacked: true },
          linkedProject: { id: 44, status: 'draft' },
        }}
        onClose={() => {}}
        onCompleteService={onCompleteService}
        onReviewCheckout={onReviewCheckout}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open project details' }));
    await waitFor(() => expect(onCompleteService).toHaveBeenCalledTimes(1));
    expect(onReviewCheckout).not.toHaveBeenCalled();
    cleanup();
  });
});

describe('MobileAppointmentDetailSheet consultation outcome', () => {
  it('offers Consultation outcome on a Waves Assessment and opens the sheet with its saved read', async () => {
    const fetchMock = vi.fn(async (url) => ({
      ok: true,
      json: async () => (String(url).includes('/consultations/')
        ? { outcome: { outcome: 'cold', interests: [], follow_up_at: null } }
        : {}),
    }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      render(
        <MobileAppointmentDetailSheet
          service={{ ...baseService, serviceType: 'Waves Assessment', status: 'completed' }}
          onClose={() => {}}
        />,
      );
      fireEvent.click(screen.getByText('Consultation outcome'));
      await waitFor(() => expect(screen.getByRole('radio', { name: 'Cold' }).getAttribute('aria-checked')).toBe('true'));
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/admin/consultations/55/outcome'))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      cleanup();
    }
  });

  it('does not offer it on other services', () => {
    renderSheet('confirmed');
    expect(screen.queryByText('Consultation outcome')).toBeNull();
    cleanup();
  });
});

// Schedule access codes (owner ruling 2026-10-26): Access under Location.
describe('MobileAppointmentDetailSheet Access section', () => {
  const gateService = { ...baseService, status: 'confirmed', propertyAlerts: [{ type: 'gate', text: 'Gate: #4821 (neighborhood)' }] };

  it("shows the stop's codes between Location and the appointment note", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}), clone() { return this; }, text: async () => '', headers: { get: () => null } })));
    try {
      render(<MobileAppointmentDetailSheet service={gateService} onClose={() => {}} />);
      const access = screen.getByRole('region', { name: 'Access' });
      expect(access.textContent).toContain('#4821');
      expect(screen.getByText('Location').compareDocumentPosition(access) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(access.compareDocumentPosition(screen.getByLabelText('Appointment note')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/admin/access-codes/visits/55', expect.anything()));
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('has no Access section while the gate is off', () => {
    renderSheet('confirmed');
    expect(screen.queryByRole('region', { name: 'Access' })).toBeNull();
    cleanup();
  });
});

describe('MobileAppointmentDetailSheet 1-tap Message jump and anti-slop controls', () => {
  it('saves a dirty appointment note before closing and calling onMessage', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    vi.stubGlobal('fetch', fetchMock);
    const onClose = vi.fn();
    const onMessage = vi.fn();
    try {
      render(
        <MobileAppointmentDetailSheet
          service={{ ...baseService, status: 'confirmed', customerPhone: '(941) 555-0144' }}
          onClose={onClose}
          onMessage={onMessage}
        />,
      );
      const messageBtn = screen.getByRole('button', { name: 'Message' });
      expect(messageBtn.className).not.toContain('rounded-full');
      expect(screen.getByRole('button', { name: 'Close' }).className).not.toContain('rounded-full');

      fireEvent.change(screen.getByRole('textbox', { name: 'Appointment note' }), {
        target: { value: 'Gate unlocked by owner' },
      });
      fireEvent.click(messageBtn);

      await waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/dispatch/55/note',
        expect.objectContaining({ method: 'PATCH' }),
      );
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
        id: 55,
        customerPhone: '(941) 555-0144',
        notes: 'Gate unlocked by owner',
      }));
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('hides Message when the customer has no phone number', () => {
    render(
      <MobileAppointmentDetailSheet
        service={{ ...baseService, status: 'confirmed', customerPhone: '' }}
        onClose={() => {}}
        onMessage={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Message' })).toBeNull();
    cleanup();
  });
});

describe('mobile access to appointment availability', () => {
  it('offers no Reschedule button in the header (removed 2026-12-20, owner call)', () => {
    try {
      render(<MobileAppointmentDetailSheet service={{ ...baseService, status: 'confirmed' }} onClose={vi.fn()} />);
      expect(screen.queryByRole('button', { name: 'Reschedule' })).toBeNull();
    } finally {
      cleanup();
    }
  });

  it.each([['confirmed', true], ['on_site', true], ['completed', false], ['cancelled', false]])(
    'offers No treatment needed only while the visit is open (%s)', (status, visible) => {
      try {
        renderSheet(status);
        expect(!!screen.queryByRole('button', { name: 'No treatment needed' })).toBe(visible);
      } finally {
        cleanup();
      }
    });

  it.each([
    ['an invoice is already attached', { checkoutInvoiceId: 'inv-1', checkoutInvoiceTotal: 117, checkoutInvoiceStatus: 'sent' }],
    ['the visit is prepaid', { prepaidAmount: 117 }],
  ])('does not offer No treatment needed when %s (the confirm step promises no charge)', (_label, money) => {
    try {
      render(<MobileAppointmentDetailSheet service={{ ...baseService, status: 'confirmed', ...money }} onClose={vi.fn()} />);
      expect(screen.queryByRole('button', { name: 'No treatment needed' })).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('closes the visit as inspection only with no products, no review ask, and the fixed customer text', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    vi.stubGlobal('fetch', fetchMock);
    const onNoTreatmentCompleted = vi.fn();
    try {
      render(<MobileAppointmentDetailSheet service={{ ...baseService, status: 'confirmed' }}
        onBillingChanged={onNoTreatmentCompleted} onClose={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'No treatment needed' }));
      // Opening the confirm step sends nothing.
      expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/complete'))).toHaveLength(0);
      fireEvent.change(screen.getByLabelText('Note'), { target: { value: ' Fleas are gone. ' } });
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      await waitFor(() => expect(onNoTreatmentCompleted).toHaveBeenCalledTimes(1));
      const [url, options] = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/admin/dispatch/55/complete'));
      expect(url).toContain('/admin/dispatch/55/complete');
      expect(options.method).toBe('POST');
      expect(options.headers['Idempotency-Key']).toMatch(/^no-treatment-55-/);
      expect(JSON.parse(options.body)).toEqual({
        visitOutcome: 'inspection_only', noTreatmentNeeded: true, technicianNotes: 'Fleas are gone.',
        products: [], areasServiced: [], sendCompletionSms: true, requestReview: false,
      });
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['saves an edited appointment note before opening the confirm step', true],
    ['stays on the sheet without opening the confirm step when the appointment note cannot be saved', false],
  ])('%s', async (_label, noteSaves) => {
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (!noteSaves) throw new Error('offline');
      return { ok: true, json: async () => ({ success: true }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('alert', vi.fn());
    try {
      render(<MobileAppointmentDetailSheet service={{ ...baseService, status: 'confirmed' }} onBillingChanged={vi.fn()} onClose={vi.fn()} />);
      fireEvent.change(screen.getByRole('textbox', { name: 'Appointment note' }), { target: { value: 'Gate unlocked by owner' } });
      fireEvent.click(screen.getByRole('button', { name: 'No treatment needed' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/dispatch/55/note',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ notes: 'Gate unlocked by owner' }) })));
      if (noteSaves) {
        expect(await screen.findByRole('button', { name: 'Complete visit' })).toBeTruthy();
      } else {
        await waitFor(() => expect(globalThis.alert).toHaveBeenCalled());
        expect(screen.queryByRole('button', { name: 'Complete visit' })).toBeNull();
        expect(screen.getByRole('textbox', { name: 'Appointment note' }).value).toBe('Gate unlocked by owner');
      }
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('keeps the confirm step open with the server reason when the closeout is refused, and retries on the same key', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 502, json: async () => ({ error: 'The completion text could not be sent.' }) });
    vi.stubGlobal('fetch', fetchMock);
    const onNoTreatmentCompleted = vi.fn();
    try {
      render(<MobileAppointmentDetailSheet service={{ ...baseService, status: 'confirmed' }}
        onBillingChanged={onNoTreatmentCompleted} onClose={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'No treatment needed' }));
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      expect((await screen.findByRole('alert')).textContent).toBe('The completion text could not be sent.');
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/complete'))).toHaveLength(2));
      // The retry replays the same closeout: same key, same body, and the note is locked so it cannot drift.
      const sends = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/complete')).map(([, o]) => [o.headers['Idempotency-Key'], o.body]);
      expect(sends[0]).toEqual(sends[1]);
      expect(screen.getByLabelText('Note').disabled).toBe(true);
      expect(onNoTreatmentCompleted).not.toHaveBeenCalled();
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('does not fabricate notes on Complete Service when notesEditable is false', () => {
    const onCompleteService = vi.fn();
    const { notes: _omit, ...unloadedService } = baseService;
    try {
      render(
        <MobileAppointmentDetailSheet
          service={{ ...unloadedService, status: 'confirmed' }}
          notesEditable={false}
          onCompleteService={onCompleteService}
          onClose={vi.fn()}
        />,
      );
      expect(screen.queryByRole('textbox')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /Complete/i }));
      expect(onCompleteService).toHaveBeenCalledTimes(1);
      expect(Object.prototype.hasOwnProperty.call(onCompleteService.mock.calls[0][0], 'notes')).toBe(false);
    } finally {
      cleanup();
    }
  });
});

function LocationSpy() {
  const loc = useLocation();
  return <div data-testid="location-spy">{`${loc.pathname}${loc.search}`}</div>;
}

describe('Customer row navigation', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function renderCustomerRow({ adminActions = true, customerId = 9, save } = {}) {
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      if (options?.method === 'PATCH' && url.endsWith('/note')) return save();
      return { ok: true, json: async () => ({}) };
    }));
    render(
      <MemoryRouter initialEntries={['/admin/dispatch']}>
        <LocationSpy />
        <MobileAppointmentDetailSheet
          service={{ ...baseService, status: 'confirmed', customerId }}
          adminActions={adminActions}
          onClose={vi.fn()}
        />
      </MemoryRouter>,
    );
    return screen.getByRole('button', { name: /Test Customer/i });
  }

  it('opens Customer 360 directly with the appointment customer ID', () => {
    fireEvent.click(renderCustomerRow({ customerId: 'cust/9 & more' }));
    expect(screen.getByTestId('location-spy').textContent).toBe('/admin/customers?customerId=cust%2F9%20%26%20more');
    expect(screen.queryByTestId('mobile-customer-detail-sheet')).toBeNull();
  });

  it('waits for a single note save before leaving the appointment', async () => {
    let resolveNote;
    const pending = new Promise((resolve) => { resolveNote = resolve; });
    const save = vi.fn(() => pending);
    const row = renderCustomerRow({ save });
    fireEvent.change(screen.getByLabelText('Appointment note'), { target: { value: 'Side gate' } });
    fireEvent.click(row);
    fireEvent.click(row);
    expect(save).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('location-spy').textContent).toBe('/admin/dispatch');

    await act(async () => resolveNote({ ok: true, json: async () => ({}) }));
    expect(screen.getByTestId('location-spy').textContent).toBe('/admin/customers?customerId=9');
  });

  it('keeps the appointment and note open when saving fails', async () => {
    vi.stubGlobal('alert', vi.fn());
    const row = renderCustomerRow({ save: () => ({ ok: false, status: 500, json: async () => ({ error: 'offline' }) }) });
    fireEvent.change(screen.getByLabelText('Appointment note'), { target: { value: 'Gate jammed' } });
    fireEvent.click(row);
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Failed to save note: offline'));
    expect(screen.getByTestId('location-spy').textContent).toBe('/admin/dispatch');
    expect(screen.getByLabelText('Appointment note').value).toBe('Gate jammed');
  });

  it('keeps technicians in the restricted customer sheet for this visit', () => {
    fireEvent.click(renderCustomerRow({ adminActions: false }));
    expect(screen.getByTestId('location-spy').textContent).toBe('/admin/dispatch');
    const sheet = screen.getByTestId('mobile-customer-detail-sheet');
    expect(sheet.getAttribute('data-customer-id')).toBe('9');
    expect(sheet.getAttribute('data-focus-service-id')).toBe('55');
  });
});
