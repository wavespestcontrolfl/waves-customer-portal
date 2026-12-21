// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EmergencyContactsView from './EmergencyContactsView';
import { VERIFIED_EMERGENCY_ROOMS, buildEmergencyVcard } from '../../constants/emergencyDirectory';

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem('waves_admin_token', 'synthetic-token');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('EmergencyContactsView', () => {
  it('renders core emergency contacts, 13 verified ERs, and Maps link offline with zero sms: links', () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const { container } = render(<EmergencyContactsView variant="communications" reporterId="tech-1" />);

    expect(screen.getByRole('link', { name: 'Call 911' })).toHaveAttribute('href', 'tel:911');
    expect(screen.getByRole('link', { name: /Poison Control/i })).toHaveAttribute('href', 'tel:18002221222');
    expect(screen.getByRole('link', { name: /FL State Watch/i })).toHaveAttribute('href', 'tel:18003200519');
    expect(screen.getByRole('link', { name: /NRC Federal Spill/i })).toHaveAttribute('href', 'tel:18004248802');
    expect(screen.getByRole('link', { name: /Call Waves Office/i })).toHaveAttribute('href', 'tel:+19412975749');
    expect(screen.getByRole('link', { name: /Find nearest ER in Maps/i })).toHaveAttribute('href', expect.stringMatching(/maps\.apple\.com|google\.com\/maps/));

    // All 13 verified Manatee/Sarasota/Charlotte ERs render offline with explicit facility types.
    for (const er of VERIFIED_EMERGENCY_ROOMS) {
      expect(screen.getByText(er.name)).toBeInTheDocument();
    }
    expect(screen.getAllByText(/Freestanding ER · 24 hr · Transfer may be needed/i).length).toBeGreaterThanOrEqual(4);
    expect(screen.queryByText(/JB351547/)).not.toBeInTheDocument();
    expect(screen.queryByText(/eyewash bottles|call office first/i)).not.toBeInTheDocument();
    expect(screen.getByText(/call Adam and tap Alert office/i)).toBeInTheDocument();
    expect(screen.getAllByText(/fresh-water tank or nearest hose spigot/i).length).toBeGreaterThanOrEqual(1);

    // Hard isolation: zero sms: links anywhere in the emergency contact book.
    const links = [...container.querySelectorAll('a[href]')];
    expect(links.some((a) => a.getAttribute('href')?.startsWith('sms:'))).toBe(false);

    // Manual area filter narrows ER list without GPS prompts.
    fireEvent.click(screen.getByRole('tab', { name: 'Port Charlotte' }));
    expect(screen.getByText('AdventHealth Port Charlotte')).toBeInTheDocument();
    expect(screen.getByText('HCA Florida Fawcett Hospital')).toBeInTheDocument();
    expect(screen.queryByText('Manatee Memorial Hospital')).not.toBeInTheDocument();
  });

  it('shows server-returned Adam direct cell per user and isolates cached cell across accounts', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        emergency: {
          fieldLeadName: 'Adam',
          fieldLeadPhone: '(941) 555-0199',
          fieldLeadTel: 'tel:+19415550199',
        },
        products: [],
      }),
    }));

    const { rerender } = render(<EmergencyContactsView variant="communications" reporterId="tech-a" />);
    const adamLink = await screen.findByRole('link', { name: /Call Adam · \(941\) 555-0199/i });
    expect(adamLink).toHaveAttribute('href', 'tel:+19415550199');

    // Switching to another reporter while offline must not leak tech-a's cached payload.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    rerender(<EmergencyContactsView variant="communications" reporterId="tech-b" />);
    await waitFor(() => expect(screen.queryByRole('link', { name: /Call Adam/i })).not.toBeInTheDocument());
  });

  it('queues an offline alert with honest status copy and retries once on reconnect without cross-tech replay', async () => {
    let alertCalls = 0;
    const fetchMock = vi.fn(async (url, opts) => {
      if (String(url).includes('/tech/sos/alert')) {
        alertCalls += 1;
        if (alertCalls === 1) throw new Error('network down');
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: true, json: async () => ({ products: [], emergency: {} }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<EmergencyContactsView variant="communications" reporterId="tech-1" />);
    fireEvent.change(screen.getByLabelText(/Optional note for urgent office bell/i), { target: { value: 'Spill near curb' } });
    fireEvent.click(screen.getByRole('button', { name: /Alert Office/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('The office has not received this alert yet. It is saved on this phone. Call now.');
    const queuedRaw = window.localStorage.getItem('waves_tech_sos_outbox_v2:tech-1');
    expect(JSON.parse(queuedRaw)).toHaveLength(1);

    // Reconnect flushes the queued incident with the same incidentId.
    const originalId = JSON.parse(queuedRaw)[0].incidentId;
    window.dispatchEvent(new Event('online'));
    expect(await screen.findByText(/Queued alert recorded in office bell/i)).toBeInTheDocument();

    const postCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes('/tech/sos/alert'));
    expect(postCalls).toHaveLength(2);
    expect(JSON.parse(postCalls[1][1].body).incidentId).toBe(originalId);
    expect(JSON.parse(window.localStorage.getItem('waves_tech_sos_outbox_v2:tech-1'))).toHaveLength(0);
  });

  it('names the emergency staff picked, and calls it general when they picked none', async () => {
    const sent = [];
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      if (String(url).includes('/tech/sos/alert')) sent.push(JSON.parse(opts.body).category);
      return { ok: true, json: async () => ({ products: [], emergency: {} }) };
    }));
    render(<EmergencyContactsView variant="communications" reporterId="tech-1" />);
    // The first playbook is on screen, but nobody picked it.
    expect(screen.getByRole('tab', { name: /Chemical Exposure/i })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Alert Office/i }));
    expect(await screen.findByText(/Alert recorded in office bell/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Vehicle Crash/i }));
    fireEvent.click(screen.getByRole('button', { name: /Alert Office/i }));
    await waitFor(() => expect(sent).toEqual(['general', 'vehicle_crash']));
  });

  it('says the office has nothing when the server refuses the alert, and sends the same one on Try again', async () => {
    const posts = [];
    let refuse = true;
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      if (!String(url).includes('/tech/sos/alert')) return { ok: true, json: async () => ({ products: [], emergency: {} }) };
      posts.push(JSON.parse(opts.body).incidentId);
      return refuse ? { ok: false, status: 503, json: async () => ({ error: 'down' }) } : { ok: true, json: async () => ({ ok: true }) };
    }));
    render(<EmergencyContactsView variant="communications" reporterId="tech-1" />);
    fireEvent.click(screen.getByRole('button', { name: /Alert Office/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/office has not received this alert yet/i);

    refuse = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Queued alert recorded in office bell/i)).toBeInTheDocument();
    expect(posts).toHaveLength(2);
    expect(posts[1]).toBe(posts[0]);
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('builds a valid vCard for iPhone Contacts with public emergency numbers and optional field lead', () => {
    const vcf = buildEmergencyVcard({ fieldLeadName: 'Adam', fieldLeadPhone: '(941) 555-0199' });
    expect(vcf).toContain('FN:Poison Control (Waves)');
    expect(vcf).toContain('TEL;TYPE=WORK,VOICE:+18002221222');
    expect(vcf).toContain('FN:FL State Watch Spill Line (Waves)');
    expect(vcf).toContain('TEL;TYPE=WORK,VOICE:+18003200519');
    expect(vcf).toContain('FN:National Response Center (Waves)');
    expect(vcf).toContain('FN:Waves Office & Dispatch');
    expect(vcf).toContain('FN:Adam (Waves Field Lead)');
    expect(vcf).toContain('TEL;TYPE=WORK,VOICE:+19415550199');
  });
});
