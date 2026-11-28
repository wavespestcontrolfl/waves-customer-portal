// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => ({ on: vi.fn(), off: vi.fn(), disconnect: vi.fn() })),
}));
vi.mock('@react-google-maps/api', () => ({
  useJsApiLoader: () => ({ isLoaded: false }),
  GoogleMap: () => null,
  Marker: () => null,
}));
vi.mock('../lib/stripeLoader', () => ({ getStripe: vi.fn() }));
vi.mock('../utils/api', () => ({ default: { sendVisitPrepPhotos: vi.fn() } }));

import { useNoIndexMeta, usePageTitle } from '../hooks/useNoIndexMeta';
import WavesShell from '../components/brand/WavesShell';
import VisitPrepPhotoSheet from '../components/visit-prep/VisitPrepPhotoSheet';
import StatementPayPage from './StatementPayPage';
import TrackPage from './TrackPage';
import ContractSignPage from './ContractSignPage';
import InstallPrompt from '../components/InstallPrompt';
import PriceChangeNoticePage from './PriceChangeNoticePage';
import ServiceOutlinePage from './ServiceOutlinePage';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.querySelectorAll('meta[name="robots"]').forEach((el) => el.remove());
  document.title = '';
});

function jsonResp(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

describe('PR 3 customer SPA core audit regressions', () => {
  it('useNoIndexMeta and usePageTitle update head metadata and restore cleanly on unmount', () => {
    document.title = 'Initial Title';
    function Probe() {
      useNoIndexMeta('noindex, nofollow');
      usePageTitle('Private Route | Waves Pest Control');
      return <div>probe</div>;
    }
    const { unmount } = render(<Probe />);
    const meta = document.head.querySelector('meta[name="robots"]');
    expect(meta).not.toBeNull();
    expect(meta.getAttribute('content')).toBe('noindex, nofollow');
    expect(document.title).toBe('Private Route | Waves Pest Control');

    unmount();
    expect(document.head.querySelector('meta[name="robots"]')).toBeNull();
    expect(document.title).toBe('Initial Title');
  });

  it('WavesShell guards against nested shells and removes overlapping negative icon margins', () => {
    const { container } = render(
      <WavesShell>
        <WavesShell>
          <p>inner content</p>
        </WavesShell>
      </WavesShell>,
    );
    expect(container.querySelectorAll('header[data-waves-shell-header]')).toHaveLength(1);
    expect(container.querySelectorAll('main#waves-shell-main')).toHaveLength(1);
    expect(container.querySelectorAll('footer[data-waves-shell-footer]')).toHaveLength(1);
    const links = container.querySelectorAll('header a.waves-shell-icon-link');
    expect(links.length).toBeGreaterThanOrEqual(4);
    for (const a of links) {
      expect(a.style.margin).not.toContain('-');
      expect(a.style.minHeight).toBe('44px');
    }
  });

  it('VisitPrepPhotoSheet portals its modal into document.body outside card containers', () => {
    const { container } = render(
      <div data-testid="glass-card" data-glass="card">
        <VisitPrepPhotoSheet open onClose={vi.fn()} scheduledServiceId="svc-1" photosRemaining={3} />
      </div>,
    );
    const card = container.querySelector('[data-testid="glass-card"]');
    const dialog = screen.getByRole('dialog', { name: 'Send photos' });
    expect(card.contains(dialog)).toBe(false);
    expect(document.body.contains(dialog)).toBe(true);
  });

  it('StatementPayPage rejects unknown/canceled ACH PaymentIntent status and destroys Stripe element on unmount', async () => {
    const destroy = vi.fn();
    const { getStripe } = await import('../lib/stripeLoader');
    getStripe.mockResolvedValue({
      elements: vi.fn(() => ({
        create: vi.fn(() => ({
          on: vi.fn((evt, cb) => { if (evt === 'ready') setTimeout(cb, 0); }),
          mount: vi.fn(),
          destroy,
        })),
      })),
      confirmPayment: vi.fn(async () => ({ paymentIntent: { id: 'pi_1', status: 'canceled' } })),
    });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (!init || !init.method || init.method === 'GET') {
        return jsonResp({
          statement: { number: 'ST-9', payable: true, status: 'open', subtotal: 100, total: 100, tax_amount: 0 },
          billTo: { company: 'Bay HOA', ap_email: 'ap@bay.example' },
          lines: [],
          publishableKey: 'pk_test',
          surchargeRateBps: 290,
        });
      }
      if (String(url).endsWith('/setup')) {
        return jsonResp({ clientSecret: 'cs_1', paymentIntentId: 'pi_1', baseAmount: 100, publishableKey: 'pk_test' });
      }
      return jsonResp({});
    }));

    const { unmount } = render(
      <MemoryRouter initialEntries={['/pay/statement/tok1']}>
        <Routes><Route path="/pay/statement/:token" element={<StatementPayPage />} /></Routes>
      </MemoryRouter>,
    );
    const btn = await screen.findByRole('button', { name: 'Continue to payment' });
    await waitFor(() => expect(btn).not.toBeDisabled());
    fireEvent.click(btn);

    expect(await screen.findByRole('alert')).toHaveTextContent(/not completed/i);
    expect(screen.queryByText(/your payment is in/i)).not.toBeInTheDocument();

    unmount();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('TrackPage formats UTC arrival windows in America/New_York and renders an h1 for en-route and cancelled states', async () => {
    const fetchMock = vi.fn(async (url, init) => {
      if (init?.method === 'POST') return { ok: true, status: 204 };
      if (String(url).includes('enroute')) {
        return jsonResp({
          state: 'en_route',
          tech: { firstName: 'Sam' },
          vehicle: { etaMinutes: 12 },
          service: { type: 'Pest Control' },
          meta: { pollIntervalSeconds: 0 },
        });
      }
      if (String(url).includes('cancelled')) {
        return jsonResp({
          state: 'cancelled',
          service: { type: 'Pest Control' },
          window: { start: '2026-11-18T14:00:00Z' },
          meta: { pollIntervalSeconds: 0 },
        });
      }
      return jsonResp({
        state: 'scheduled',
        service: { type: 'Pest Control' },
        window: { start: '2026-11-18T14:00:00Z' },
        meta: { pollIntervalSeconds: 0 },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 14:00Z in EST (UTC-5) is always 9:00 AM–11:00 AM ET
    const { unmount: unmount1 } = render(
      <MemoryRouter initialEntries={['/track/sched%20tok']}>
        <Routes><Route path="/track/:token" element={<TrackPage />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { level: 1, name: /9:00 AM–11:00 AM/i })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/public/track/sched%20tok'));
    unmount1();

    const { unmount: unmount2 } = render(
      <MemoryRouter initialEntries={['/track/enroute']}>
        <Routes><Route path="/track/:token" element={<TrackPage />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { level: 1, name: /Sam arrives in/i })).toBeInTheDocument();
    unmount2();

    render(
      <MemoryRouter initialEntries={['/track/cancelled']}>
        <Routes><Route path="/track/:token" element={<TrackPage />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { level: 1, name: /was cancelled/i })).toBeInTheDocument();
  });

  it('ContractSignPage shows a friendly Retry state on transient fetch error without leaking raw Failed to fetch', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('Failed to fetch');
      return jsonResp({
        contract: {
          id: 'c1',
          recipientName: 'Alex Morgan',
          status: 'sent',
          requiresSignature: true,
          contractType: 'service_agreement',
          serviceName: 'Pest Control',
        },
      });
    }));

    render(
      <MemoryRouter initialEntries={['/contract/tok-1']}>
        <Routes><Route path="/contract/:token" element={<ContractSignPage />} /></Routes>
      </MemoryRouter>,
    );
    const retryBtn = await screen.findByRole('button', { name: /try again/i });
    expect(screen.queryByText(/Failed to fetch/i)).not.toBeInTheDocument();
    fireEvent.click(retryBtn);
    await waitFor(() => expect(screen.getByDisplayValue('Alex Morgan')).toBeInTheDocument());
  });

  it('InstallPrompt tolerates blocked sessionStorage without throwing', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    expect(() => render(
      <MemoryRouter initialEntries={['/login']}>
        <InstallPrompt />
      </MemoryRouter>,
    )).not.toThrow();
  });

  it('PriceChangeNoticePage and ServiceOutlinePage place noindex in document.head and clean it up on unmount', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('price-change')) {
        return jsonResp({
          firstName: 'Jordan',
          currentPrice: '$49',
          newPrice: '$54',
          cadenceLabel: 'month',
          effectiveDate: 'January 1, 2027',
          review: true,
          headline: 'Rate review',
          paragraphs: ['Thank you for your business.'],
        });
      }
      return jsonResp({ packet: { content: { programKey: 'pest', title: 'Pest' } } });
    }));

    const { unmount: unmountPrice } = render(
      <MemoryRouter initialEntries={['/price-change/tok-a']}>
        <Routes><Route path="/price-change/:token" element={<PriceChangeNoticePage />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(document.head.querySelector('meta[name="robots"]')).not.toBeNull());
    expect(document.body.querySelector('meta[name="robots"]')).toBeNull();
    unmountPrice();
    expect(document.head.querySelector('meta[name="robots"]')).toBeNull();

    const { unmount: unmountOutline } = render(
      <MemoryRouter initialEntries={['/outline/tok-b']}>
        <Routes><Route path="/outline/:token" element={<ServiceOutlinePage />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(document.head.querySelector('meta[name="robots"]')?.getAttribute('content')).toBe('noindex,nofollow,noarchive'));
    unmountOutline();
    expect(document.head.querySelector('meta[name="robots"]')).toBeNull();
  });
});
