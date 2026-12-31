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
vi.mock('../../lib/completion-photo', () => ({ completionPhotoFromUrl: async (url, name) => ({ data: `data:${url}`, name }) }));
vi.mock('../../lib/cardHoldCancel', () => ({
  confirmCardHoldFeeChoice: vi.fn(),
}));

import MobileAppointmentDetailSheet from './MobileAppointmentDetailSheet';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { setDictationPending } from '../../hooks/dictationPending';

window.scrollTo = vi.fn();

const baseService = {
  id: 55,
  customerId: 9,
  customerName: 'Test Customer',
  customerPhone: '(941) 555-0144',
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
    const onClose = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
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
    await screen.findByText('Failed to save note: offline');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('Failed to save note: offline')).toBeNull());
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

// Owner 2026-12-29: how an assessment went is not asked; the estimate says whether it sold.
it('a Waves Assessment has no Consultation outcome button and reads no outcome', () => {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  vi.stubGlobal('fetch', fetchMock);
  try {
    render(<MobileAppointmentDetailSheet service={{ ...baseService, serviceType: 'Waves Assessment', status: 'completed' }} onClose={() => {}} />);
    expect(screen.queryByText('Consultation outcome')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/consultations/'))).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    cleanup();
  }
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

  // The confirm step's three requests, answered by path. `answers` maps a path ending to ({ ok, status, body }).
  const noTreatmentFetch = (answers = {}) => vi.fn().mockImplementation(async (url) => {
    const hit = Object.keys(answers).find((end) => String(url).endsWith(end));
    const { ok = true, status = 200, body = { success: true } } = (hit && answers[hit]()) || {};
    return { ok, status, json: async () => body };
  });
  const sentTo = (fetchMock, end) => fetchMock.mock.calls.filter(([u]) => String(u).endsWith(end)).map(([, o]) => ({ headers: o.headers, body: JSON.parse(o.body) }));
  const openNoTreatment = (words, onDone, { text = true } = {}) => {
    render(<MobileAppointmentDetailSheet service={{ ...baseService, status: 'confirmed', customerPhone: '(941) 555-0144' }}
      onBillingChanged={onDone} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'No treatment needed' }));
    if (words) fireEvent.change(screen.getByLabelText('Visit report'), { target: { value: words } });
    if (text) fireEvent.click(screen.getByLabelText('Text customer'));
  };

  it('closes the visit with no automatic text, puts the words on its report, then texts the customer exactly what the tech wrote', async () => {
    const fetchMock = noTreatmentFetch();
    vi.stubGlobal('fetch', fetchMock);
    const onDone = vi.fn();
    try {
      openNoTreatment(null, onDone);
      // Nothing is sent by opening the step, and there is no default wording to send.
      expect(screen.getByLabelText('Visit report').value).toBe('');
      // A text needs words or a photo. It stops short of the 1,600-character limit, leaving room for the review line.
      expect(screen.getByRole('button', { name: 'Complete visit' }).disabled).toBe(true);
      fireEvent.change(screen.getByLabelText('Visit report'), { target: { value: 'x'.repeat(1401) } });
      expect(screen.getByRole('button', { name: 'Complete visit' }).disabled).toBe(true);
      fireEvent.change(screen.getByLabelText('Visit report'), { target: { value: ' Fleas are gone, so no treatment today. ' } });
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      const [closeout] = sentTo(fetchMock, '/admin/dispatch/55/complete');
      expect(closeout.headers['Idempotency-Key']).toMatch(/^no-treatment-55-/);
      expect(closeout.body).toEqual({
        visitOutcome: 'inspection_only', noTreatmentNeeded: true, technicianNotes: 'Fleas are gone, so no treatment today.', customerRecap: 'Fleas are gone, so no treatment today.', completionPhotos: [],
        products: [], areasServiced: [], sendCompletionSms: false, requestReview: false,
      });
      expect(sentTo(fetchMock, '/admin/communications/sms').map((s) => s.body)).toEqual([
        { to: '(941) 555-0144', customerId: 9, body: 'Fleas are gone, so no treatment today.' },
      ]);
      expect(sentTo(fetchMock, '/customer-link')).toHaveLength(0);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it.each([['is left empty', null], ['holds only spaces', '   ']])('closes the visit and texts nobody when the bar %s', async (_label, words) => {
    const fetchMock = noTreatmentFetch();
    vi.stubGlobal('fetch', fetchMock);
    const onDone = vi.fn();
    try {
      openNoTreatment(words, onDone, { text: false });
      // The review link goes in the text: with none, it is not offered.
      expect(screen.queryByLabelText('Add review link')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(sentTo(fetchMock, '/admin/dispatch/55/complete').map((s) => s.body)).toEqual([{
        visitOutcome: 'inspection_only', noTreatmentNeeded: true, technicianNotes: '', customerRecap: '', completionPhotos: [],
        products: [], areasServiced: [], sendCompletionSms: false, requestReview: false,
      }]);
      expect(sentTo(fetchMock, '/admin/communications/sms')).toHaveLength(0);
      expect(sentTo(fetchMock, '/customer-link')).toHaveLength(0);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('puts the words on the report and texts nobody unless Text customer is on', async () => {
    const fetchMock = noTreatmentFetch();
    vi.stubGlobal('fetch', fetchMock);
    const onDone = vi.fn();
    try {
      openNoTreatment('The lawn needs plugs before treatments will help.\n\nOur website: https://wavespestcontrol.com', onDone, { text: false });
      expect(screen.getByLabelText('Text customer').getAttribute('aria-checked')).toBe('false');
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      // A link belongs to a text, never to the report.
      expect(sentTo(fetchMock, '/admin/dispatch/55/complete')[0].body.customerRecap).toBe('The lawn needs plugs before treatments will help.');
      expect(sentTo(fetchMock, '/admin/communications/sms')).toHaveLength(0);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('puts an added photo on the report and in the text', async () => {
    const photo = { key: `sms-attachments/${Date.now()}-a.jpg`, fileName: 'lawn.jpg', size: 10 };
    const fetchMock = noTreatmentFetch({ '/admin/communications/attach': () => ({ body: { attachments: [photo] } }) });
    vi.stubGlobal('fetch', fetchMock);
    const objectUrl = URL.createObjectURL;
    URL.createObjectURL = () => 'blob:lawn';
    const onDone = vi.fn();
    try {
      openNoTreatment('The lawn needs plugs.', onDone);
      const picker = document.querySelector('[role="dialog"] input[type="file"]');
      fireEvent.change(picker, { target: { files: [new File(['x'], 'lawn.jpg', { type: 'image/jpeg' })] } });
      await screen.findByAltText('lawn.jpg');
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(sentTo(fetchMock, '/admin/dispatch/55/complete')[0].body.completionPhotos).toEqual([{ data: 'data:blob:lawn', name: 'lawn.jpg', photoType: 'after', sortOrder: 0 }]);
      expect(sentTo(fetchMock, '/admin/communications/sms')[0].body.mediaAttachments).toEqual([photo]);
    } finally {
      URL.createObjectURL = objectUrl;
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['keeps an explanation with a link inside it', 'The lawn needs plugs before we can treat it; see https://example.com/lawn-care for the next steps.', 'The lawn needs plugs before we can treat it; see for the next steps.'],
    ['drops a line that is only a saved link', 'Our website: https://wavespestcontrol.com', ''],
  ])('%s', async (_label, words, onReport) => {
    const fetchMock = noTreatmentFetch();
    vi.stubGlobal('fetch', fetchMock);
    const onDone = vi.fn();
    try {
      openNoTreatment(words, onDone, { text: false });
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(sentTo(fetchMock, '/admin/dispatch/55/complete')[0].body.customerRecap).toBe(onReport);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('keeps the step open when a photo misses the report, and a retry sends only the photo', async () => {
    const photo = { key: `sms-attachments/${Date.now()}-a.jpg`, fileName: 'lawn.jpg', size: 10 };
    let storageDown = true;
    const visit = { customerId: 9 };
    const fetchMock = vi.fn().mockImplementation(async (url) => {
      const path = String(url);
      const answer = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });
      if (path.endsWith('/attach')) return answer({ attachments: [photo] });
      if (path.endsWith('/complete')) return answer({ success: true, completionPhotoUpload: { uploaded: 0, failed: 1 }, servicePhotoVisit: visit });
      if (path.endsWith('/tech/services/55/photos')) return storageDown ? answer({ error: 'Storage is down' }, false) : answer({ photo: { id: 'p1' }, reconcileRequired: true, serviceRecordId: 'r1', visit });
      return answer({ success: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    const objectUrl = URL.createObjectURL;
    URL.createObjectURL = () => 'image/jpeg;base64,eA==';
    const calls = (end) => fetchMock.mock.calls.filter(([u]) => String(u).endsWith(end));
    const onDone = vi.fn();
    try {
      openNoTreatment('The lawn needs plugs.', onDone);
      fireEvent.change(document.querySelector('[role="dialog"] input[type="file"]'), { target: { files: [new File(['x'], 'lawn.jpg', { type: 'image/jpeg' })] } });
      await screen.findByAltText('lawn.jpg');
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      expect((await screen.findByRole('alert')).textContent).toBe('A photo is not on the report yet. Try again.');
      expect(onDone).not.toHaveBeenCalled();
      storageDown = false;
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect([calls('/complete').length, calls('/admin/communications/sms').length, calls('/photos').length, calls('/photos/reconcile').length]).toEqual([1, 1, 2, 1]);
      expect(calls('/photos')[1][1].body.get('expectedVisit')).toBe(JSON.stringify(visit));
    } finally {
      URL.createObjectURL = objectUrl;
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('lets the tech change words the report refuses, and texts nothing until they pass', async () => {
    const fetchMock = noTreatmentFetch({ '/complete': () => ({ ok: false, status: 422, body: { error: 'This completion looks like it contains an access code.' } }) });
    vi.stubGlobal('fetch', fetchMock);
    try {
      openNoTreatment('Gate code is 4471.', vi.fn());
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      expect((await screen.findByRole('alert')).textContent).toBe('This completion looks like it contains an access code.');
      expect(screen.getByLabelText('Visit report').readOnly).toBe(false);
      expect(sentTo(fetchMock, '/admin/communications/sms')).toHaveLength(0);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('adds the customer\'s review link under the tech\'s words when the box is ticked', async () => {
    const fetchMock = noTreatmentFetch({
      '/customer-link': () => ({ body: { url: 'wavespc.co/rv1', line: 'Would you share how we did? It takes 30 seconds: wavespc.co/rv1\n\n', requestId: 'rr-1' } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const onDone = vi.fn();
    try {
      openNoTreatment('Fleas are gone.', onDone);
      fireEvent.click(screen.getByLabelText('Add review link'));
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(sentTo(fetchMock, '/customer-link')[0].body).toEqual({ kind: 'review_request', channel: 'sms', phone: '(941) 555-0144', customerId: 9, serviceId: 55 });
      expect(sentTo(fetchMock, '/admin/communications/sms').map((s) => s.body)).toEqual([{
        to: '(941) 555-0144', customerId: 9, reviewRequestId: 'rr-1',
        body: 'Fleas are gone.\n\nWould you share how we did? It takes 30 seconds: wavespc.co/rv1',
      }]);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('closes nothing and texts nothing when the review link is refused, and lets the tech untick it', async () => {
    const fetchMock = noTreatmentFetch({ '/customer-link': () => ({ ok: false, status: 404, body: { error: 'This customer was asked for a review recently.' } }) });
    vi.stubGlobal('fetch', fetchMock);
    try {
      openNoTreatment('Fleas are gone.', vi.fn());
      fireEvent.click(screen.getByLabelText('Add review link'));
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      expect((await screen.findByRole('alert')).textContent).toBe('This customer was asked for a review recently.');
      expect(sentTo(fetchMock, '/complete')).toHaveLength(0);
      expect(sentTo(fetchMock, '/admin/communications/sms')).toHaveLength(0);
      expect(screen.getByLabelText('Add review link').disabled).toBe(false);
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
    try {
      render(<MobileAppointmentDetailSheet service={{ ...baseService, status: 'confirmed' }} onBillingChanged={vi.fn()} onClose={vi.fn()} />);
      fireEvent.change(screen.getByRole('textbox', { name: 'Appointment note' }), { target: { value: 'Gate unlocked by owner' } });
      fireEvent.click(screen.getByRole('button', { name: 'No treatment needed' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/dispatch/55/note',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ notes: 'Gate unlocked by owner' }) })));
      if (noteSaves) {
        expect(await screen.findByRole('button', { name: 'Complete visit' })).toBeTruthy();
      } else {
        await screen.findByText('Failed to save note: offline');
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'OK' })));
        expect(screen.queryByRole('button', { name: 'Complete visit' })).toBeNull();
        expect(screen.getByRole('textbox', { name: 'Appointment note' }).value).toBe('Gate unlocked by owner');
      }
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('says the visit is complete when only the text fails, and a retry sends the same text without closing the visit again', async () => {
    let textFails = true;
    const fetchMock = noTreatmentFetch({
      '/admin/communications/sms': () => (textFails ? { ok: false, status: 422, body: { deliveryOutcome: 'not_sent', reason: 'The text could not be sent.' } } : {}),
    });
    vi.stubGlobal('fetch', fetchMock);
    const onDone = vi.fn();
    try {
      openNoTreatment('Fleas are gone.', onDone);
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      expect((await screen.findByRole('alert')).textContent).toBe('The visit is complete, but the text was not sent: The text could not be sent.');
      expect(onDone).not.toHaveBeenCalled();
      // The words are locked so the retry cannot send something else.
      expect(screen.getByLabelText('Visit report').readOnly).toBe(true);
      textFails = false;
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(sentTo(fetchMock, '/complete')).toHaveLength(1);
      const texts = sentTo(fetchMock, '/admin/communications/sms').map((s) => s.body);
      expect(texts).toHaveLength(2);
      expect(texts[0]).toEqual(texts[1]);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['the provider may hold the text', async () => ({ ok: false, status: 502, json: async () => ({ deliveryOutcome: 'uncertain', reason: 'Provider timed out.' }) })],
    ['the send got no answer', async () => { throw new Error('Failed to fetch'); }],
  ])('does not offer a second send when %s', async (_label, smsAnswer) => {
    const fetchMock = vi.fn().mockImplementation(async (url) => (String(url).endsWith('/admin/communications/sms')
      ? smsAnswer()
      : { ok: true, status: 200, json: async () => ({ success: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      openNoTreatment('Fleas are gone.', vi.fn());
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      expect((await screen.findByRole('alert')).textContent).toMatch(/^The visit is complete\. The text may have gone out, so it was not sent again\./);
      expect(screen.getByRole('button', { name: 'Complete visit' }).disabled).toBe(true);
      expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/admin/communications/sms'))).toHaveLength(1);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('tells the sheet the visit is done when the tech leaves after the text was refused', async () => {
    const fetchMock = noTreatmentFetch({ '/admin/communications/sms': () => ({ ok: false, status: 422, body: { reason: 'Customer has opted out of texts.' } }) });
    vi.stubGlobal('fetch', fetchMock);
    const onDone = vi.fn();
    try {
      openNoTreatment('Fleas are gone.', onDone);
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      expect((await screen.findByRole('alert')).textContent).toBe('The visit is complete, but the text was not sent: Customer has opted out of texts.');
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      expect(onDone).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('offers a technician login the text without the admin-only review link, and no closeout on a grouped visit', () => {
    try {
      const visit = { ...baseService, status: 'confirmed', customerPhone: '(941) 555-0144' };
      render(<MobileAppointmentDetailSheet service={visit} adminActions={false} onClose={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'No treatment needed' }));
      expect(screen.getByLabelText('Visit report')).toBeTruthy();
      fireEvent.click(screen.getByLabelText('Text customer'));
      expect(screen.queryByLabelText('Add review link')).toBeNull();
      cleanup();
      render(<MobileAppointmentDetailSheet service={visit} isStoredVisitGroup onClose={vi.fn()} />);
      expect(screen.queryByRole('button', { name: 'No treatment needed' })).toBeNull();
      // The step offers a text: with no number to text, it is not offered.
      cleanup();
      render(<MobileAppointmentDetailSheet service={{ ...visit, customerPhone: '' }} onClose={vi.fn()} />);
      expect(screen.queryByRole('button', { name: 'No treatment needed' })).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('holds Complete visit while dictated words are still being transcribed', () => {
    try {
      openNoTreatment('Fleas are gone.');
      act(() => setDictationPending('test-mic', true));
      expect(screen.getByRole('button', { name: 'Complete visit' }).disabled).toBe(true);
      act(() => setDictationPending('test-mic', false));
      expect(screen.getByRole('button', { name: 'Complete visit' }).disabled).toBe(false);
    } finally {
      setDictationPending('test-mic', false);
      cleanup();
    }
  });

  it('keeps the sheet pinned while the confirm step is open', () => {
    const onActiveFlowChange = vi.fn();
    try {
      render(<MobileAppointmentDetailSheet service={{ ...baseService, status: 'confirmed' }} onActiveFlowChange={onActiveFlowChange} onClose={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'No treatment needed' }));
      expect(onActiveFlowChange.mock.calls.at(-1)[0]).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      expect(onActiveFlowChange.mock.calls.at(-1)[0]).toBeFalsy();
    } finally {
      cleanup();
    }
  });

  it('replays the same closeout when the server refuses it, and texts nothing until the visit is closed', async () => {
    const fetchMock = noTreatmentFetch({ '/complete': () => ({ ok: false, status: 409, body: { error: 'This visit is being completed elsewhere.' } }) });
    vi.stubGlobal('fetch', fetchMock);
    try {
      openNoTreatment('Fleas are gone.', vi.fn());
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      expect((await screen.findByRole('alert')).textContent).toBe('This visit is being completed elsewhere.');
      fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }));
      await waitFor(() => expect(sentTo(fetchMock, '/complete')).toHaveLength(2));
      const sends = sentTo(fetchMock, '/complete');
      expect(sends[0]).toEqual(sends[1]);
      expect(sentTo(fetchMock, '/admin/communications/sms')).toHaveLength(0);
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
    const row = renderCustomerRow({ save: () => ({ ok: false, status: 500, json: async () => ({ error: 'offline' }) }) });
    fireEvent.change(screen.getByLabelText('Appointment note'), { target: { value: 'Gate jammed' } });
    fireEvent.click(row);
    await screen.findByText('Failed to save note: offline');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'OK' })));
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

describe('finishing a visit under a "Leave now" alert', () => {
  const finishing = () => ['Complete service', 'Review & checkout'].filter((name) => screen.queryByRole('button', { name }));
  const show = (arrivalAlert, beforeLeaving) => render(
    <MobileAppointmentDetailSheet service={{ ...baseService, status: 'confirmed', estimatedPrice: 117 }} arrivalAlert={arrivalAlert} beforeLeaving={beforeLeaving} onClose={() => {}} onCompleteService={() => {}} onReviewCheckout={() => {}} />,
  );
  const alert = { title: 'Leave now', when: 'Arrive by 2:00 PM', onDismissAlert: () => {} };
  afterEach(cleanup);

  it('waits before leaving, and is back once the alert is dismissed', () => {
    const { rerender } = show(alert, true);
    expect(finishing()).toEqual([]);
    rerender(<MobileAppointmentDetailSheet service={{ ...baseService, status: 'confirmed', estimatedPrice: 117 }} onClose={() => {}} onCompleteService={() => {}} onReviewCheckout={() => {}} />);
    expect(finishing()).toEqual(['Complete service', 'Review & checkout']);
  });

  it('stays under an alert whose window has passed', () => {
    show({ ...alert, title: 'Arrival window passed' }, false);
    expect(finishing()).toEqual(['Complete service', 'Review & checkout']);
  });
});
