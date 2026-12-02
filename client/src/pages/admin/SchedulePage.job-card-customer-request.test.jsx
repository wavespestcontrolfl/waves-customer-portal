// @vitest-environment jsdom
//
// Job card "Why they booked" box (owner "ok go" 2026-10-03). Typed and texted
// words are quoted; a call's AI summary and the office's wording are not;
// nothing recorded renders nothing.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobCardCustomerRequest, JobCardCustomerTexts, JobCardPrepPhotos, JobCardTab } from './SchedulePage';

vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));

const D = { card: '#FFFFFF', text: '#111', muted: '#666', border: '#ccc' };
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('JobCardCustomerRequest', () => {
  it('quotes words the customer typed and lists the pests picked', () => {
    render(<JobCardCustomerRequest D={D} request={{ text: 'Roaches under the sink', source: 'picker', pests: ['german roach', 'ant'] }} />);
    expect(screen.getByText('Why they booked')).toBeTruthy();
    expect(screen.getByText('“Roaches under the sink”')).toBeTruthy();
    expect(screen.getByText('Customer wrote (re-service page):', { exact: false })).toBeTruthy();
    expect(screen.getByText('german roach, ant')).toBeTruthy();
  });

  it('never quotes a call summary', () => {
    render(<JobCardCustomerRequest D={D} request={{ text: 'Ants are back by the pool', source: 'call', pests: [] }} />);
    expect(screen.getByText('From the call (AI summary):', { exact: false })).toBeTruthy();
    expect(screen.getByText('Ants are back by the pool')).toBeTruthy();
    expect(screen.queryByText(/“/)).toBeNull();
  });

  it('renders nothing when nothing was recorded', () => {
    const { container } = render(<JobCardCustomerRequest D={D} request={null} />);
    expect(container.textContent).toBe('');
    const empty = render(<JobCardCustomerRequest D={D} request={{ text: null, source: 'office', pests: [] }} />);
    expect(empty.container.textContent).toBe('');
  });
});

describe('JobCardCustomerTexts', () => {
  it('quotes each text with its date', () => {
    render(<JobCardCustomerTexts D={D} texts={[{ date: '2026-09-02', text: 'Ants are back by the pool' }]} />);
    expect(screen.getByText('Customer texts (last 14 days)')).toBeTruthy();
    expect(screen.getByText('\u201CAnts are back by the pool\u201D')).toBeTruthy();
    expect(screen.getByText('2026-09-02:', { exact: false })).toBeTruthy();
  });

  it('says so when the history could not be read, and shows nothing for none or gate off', () => {
    render(<JobCardCustomerTexts D={D} texts={null} />);
    expect(screen.getByText('Text history unavailable right now.')).toBeTruthy();
    cleanup();
    expect(render(<JobCardCustomerTexts D={D} texts={[]} />).container.textContent).toBe('');
    expect(render(<JobCardCustomerTexts D={D} />).container.textContent).toBe('');
  });
});

describe('JobCardPrepPhotos', () => {
  const submissions = [{ topic: 'pest', locationOnProperty: 'back_yard', note: 'Nest by the lanai', photoIds: ['p1', 'p2'] }];

  it('shows where, the note and thumbnails from the scoped photo endpoint', async () => {
    const request = vi.fn(async () => ({ photos: [{ id: 'p1', url: 'https://example.test/p1.jpg' }] }));
    render(<JobCardPrepPhotos D={D} serviceId="svc-1" submissions={submissions} request={request} />);
    expect(screen.getByText('Photos the customer sent')).toBeTruthy();
    expect(screen.getByText('Back yard · Pest')).toBeTruthy();
    expect(screen.getByText('\u201CNest by the lanai\u201D')).toBeTruthy();
    expect(request).toHaveBeenCalledWith('/admin/schedule/svc-1/visit-prep-photos');
    await waitFor(() => expect(screen.getByAltText('Customer photo 1').getAttribute('src')).toBe('https://example.test/p1.jpg'));
    // A photo the endpoint did not sign stays a placeholder.
    expect(screen.getByLabelText('Customer photo 2 loading')).toBeTruthy();
  });

  it('withholds expired links on resume and fetches fresh ones (Codex r2)', async () => {
    const request = vi.fn(async () => ({ photos: [{ id: 'p1', url: 'https://example.test/old.jpg' }] }));
    render(<JobCardPrepPhotos D={D} serviceId="svc-1" submissions={submissions} request={request} />);
    await waitFor(() => expect(screen.getByAltText('Customer photo 1')).toBeTruthy());
    // The phone was locked past the one-hour signed links.
    const later = Date.now() + 61 * 60 * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    request.mockImplementationOnce(async () => ({ photos: [{ id: 'p1', url: 'https://example.test/new.jpg' }] }));
    try {
      act(() => { window.dispatchEvent(new Event('focus')); });
      expect(screen.queryByAltText('Customer photo 1')?.getAttribute('src')).not.toBe('https://example.test/old.jpg');
      await waitFor(() => expect(screen.getByAltText('Customer photo 1').getAttribute('src')).toBe('https://example.test/new.jpg'));
    } finally { clock.mockRestore(); }
  });

  it('a failed photo fetch still shows the note; nothing sent renders nothing', async () => {
    const request = vi.fn(async () => { throw new Error('404'); });
    render(<JobCardPrepPhotos D={D} serviceId="svc-1" submissions={submissions} request={request} />);
    await waitFor(() => expect(screen.getByText('Photos unavailable right now.', { exact: false })).toBeTruthy());
    expect(screen.getByText('\u201CNest by the lanai\u201D')).toBeTruthy();
    expect(screen.getByLabelText('Customer photo 1 unavailable')).toBeTruthy();
    // Retry fetches again at once; a success clears the notice.
    request.mockImplementationOnce(async () => ({ photos: [{ id: 'p1', url: 'https://example.test/p1.jpg' }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByAltText('Customer photo 1')).toBeTruthy());
    expect(screen.queryByText('Photos unavailable right now.', { exact: false })).toBeNull();
    cleanup();
    const none = vi.fn();
    expect(render(<JobCardPrepPhotos D={D} serviceId="svc-1" submissions={null} request={none} />).container.textContent).toBe('');
    expect(none).not.toHaveBeenCalled();
  });
});

describe('JobCardTab customer-texted MMS photos', () => {
  const baseCard = {
    enabled: true,
    serviceId: 'svc-9',
    customerId: 'cust-9',
    scheduledDate: '2026-11-29',
    strip: { name: 'Pat Sample', program: 'Quarterly Pest', phone: null, access: { codes: [] } },
    paragraph: { text: 'First visit on record.', source: 'template' },
    notes: { customerTexts: [{ date: '2026-11-28', text: 'Fallback 14d text' }] },
    sprayCheck: { windowHours: 4, forecast: null, window: 'not_today', coordsSource: 'property' },
    tank: { calibrated: true, rigs: [] },
    products: [],
  };

  it('fetches /visit-texts and renders MMS photo thumbnails when visitTexts is enabled without duplicating customerTexts', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ note: null, editable: false, customerId: 'cust-9' }),
    });
    const visitTextsRequest = vi.fn(async () => ({
      enabled: true,
      hidden: 1,
      since: '2026-11-22',
      texts: [
        {
          id: 'sms-1',
          direction: 'inbound',
          at: '2026-11-28T15:00:00.000Z',
          body: 'Bug by the pool screen',
          photos: [{ url: 'https://signed.example/mms-9.jpg', contentType: 'image/jpeg' }],
          photoCount: 1,
        },
      ],
    }));

    render(<JobCardTab card={{ ...baseCard, visitTexts: true }} loading={false} error={false} D={D} visitTextsRequest={visitTextsRequest} />);

    expect(await screen.findByText('Customer texts · since Nov 22')).toBeTruthy();
    const box = screen.getByTestId('visit-texts');
    expect(box.style.background).toBe('rgb(255, 255, 255)');
    expect(box.style.color).toBe('rgb(17, 17, 17)');
    expect(visitTextsRequest).toHaveBeenCalledWith('/admin/schedule/svc-9/visit-texts?customerId=cust-9&scheduledDate=2026-11-29');
    expect(screen.getByText('Bug by the pool screen')).toBeTruthy();
    expect(screen.getByAltText('Customer-sent photo').getAttribute('src')).toBe('https://signed.example/mms-9.jpg');
    expect(screen.getByText('1 text is hidden. Ask the office.')).toBeTruthy();
    expect(screen.queryByText('Customer texts (last 14 days)')).toBeNull();
  });

  it('falls back to JobCardCustomerTexts without calling /visit-texts when visitTexts is off', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ note: null, editable: false, customerId: 'cust-9' }),
    });
    const visitTextsRequest = vi.fn();

    render(<JobCardTab card={baseCard} loading={false} error={false} D={D} visitTextsRequest={visitTextsRequest} />);

    expect(screen.getByText('Customer texts (last 14 days)')).toBeTruthy();
    expect(screen.getByText('“Fallback 14d text”')).toBeTruthy();
    expect(visitTextsRequest).not.toHaveBeenCalled();
  });
});
