// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ServiceOutlineComposerModal from './ServiceOutlineComposerModal';

// GATE_TS_OUTLINE: the Estimates list opens the composer on a Tree & Shrub outline with outlineServiceLine "tree_shrub".
function fakeAdminFetch() {
  return vi.fn(async (path) => {
    if (path === '/admin/service-outlines/preview') {
      return { outline: { title: 'Outline title', intro: 'Intro', sections: [] }, summary: {}, validation: { status: 'passed', errors: [], warnings: [] } };
    }
    if (path.endsWith('/events')) return { events: [] };
    return { packet: { id: path.split('/').pop(), status: 'draft' } };
  });
}

const ESTIMATE = {
  id: 'estimate-1',
  customerName: 'Test Customer',
  address: '100 Test Way, Sarasota',
  lawnServiceOutline: { id: 'lawn-packet' },
  treeShrubServiceOutline: { id: 'ts-packet' },
  pestServiceOutline: { id: 'pest-packet' },
  mosquitoServiceOutline: { id: 'mosquito-packet' },
};

const previewBody = (adminFetch) => JSON.parse(adminFetch.mock.calls.find(([path]) => path === '/admin/service-outlines/preview')[1].body);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function confirmRegeneration() {
  const prompt = await screen.findByRole('dialog', { name: 'Confirmation' });
  fireEvent.click(within(prompt).getByRole('button', { name: 'Regenerate' }));
}

describe('ServiceOutlineComposerModal', () => {
  it('dismisses only the confirmation and keeps the outline open without regenerating', async () => {
    const adminFetch = fakeAdminFetch();
    const onClose = vi.fn();
    render(<ServiceOutlineComposerModal estimate={ESTIMATE} adminFetch={adminFetch} onClose={onClose} />);
    const regenerate = await screen.findByRole('button', { name: 'Regenerate' });
    fireEvent.click(regenerate);
    const prompt = await screen.findByRole('dialog', { name: 'Confirmation' });
    fireEvent.keyDown(prompt, { key: 'Escape' });
    expect(prompt).not.toBeInTheDocument();
    expect(regenerate).toHaveFocus();
    fireEvent.click(regenerate);
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: 'Cancel' }));
    expect(regenerate).toHaveFocus();
    expect(adminFetch.mock.calls.some(([path]) => path.endsWith('/regenerate'))).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(regenerate, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('restores page scrolling when the outline and its confirmation unmount together', async () => {
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const previousOverflow = document.body.style.overflow;
    const { unmount } = render(<ServiceOutlineComposerModal estimate={ESTIMATE} adminFetch={fakeAdminFetch()} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Regenerate' }));
    await screen.findByRole('dialog', { name: 'Confirmation' });
    expect(document.body.style.overflow).toBe('hidden');
    unmount();
    expect(document.body.style.overflow).toBe(previousOverflow);
  });

  it.each(['north_port_fl', 'sarasota_county_fl'])('regenerates a conflicting old outline with the verified %s jurisdiction', async (jurisdictionId) => {
    const adminFetch = vi.fn(async (path) => {
      if (path.endsWith('/preview')) return { summary: { jurisdictionId: 'north_port_fl' }, validation: {} };
      if (path.endsWith('/lawn-packet')) return { packet: { id: 'lawn-packet', legacySarasotaRule: true } };
      if (path.endsWith('/regenerate')) return {
        packet: { id: 'new-packet', status: 'approved', summary: { jurisdictionId } },
        sourcePacket: { status: 'revoked', revokedAt: '2026-10-24T12:00:00Z' },
      };
      return { events: [] };
    });
    render(<ServiceOutlineComposerModal estimate={ESTIMATE} adminFetch={adminFetch} onClose={() => {}} />);
    const choice = await screen.findByRole('combobox', { name: /which fertilizer rule/i });
    const regenerate = screen.getByRole('button', { name: 'Regenerate' });
    expect(regenerate).toBeDisabled();
    fireEvent.change(choice, { target: { value: jurisdictionId } });
    fireEvent.click(regenerate);
    await confirmRegeneration();
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/service-outlines/lawn-packet/regenerate', expect.anything()));
    const [, request] = adminFetch.mock.calls.find(([path]) => path.endsWith('/regenerate'));
    expect(JSON.parse(request.body)).toMatchObject({ jurisdictionId, revokeOld: true });
    await waitFor(() => expect(choice).not.toBeInTheDocument());
    expect(screen.getByText(jurisdictionId)).toBeInTheDocument();
    expect(screen.getByText('New outline generated. Previous link is revoked.')).toBeInTheDocument();
  });

  it.each([
    ['viewed', 'New outline saved as a draft. Previous link remains active.'],
    ['draft', 'New outline saved as a draft.'],
  ])('reports the actual link state when a replacement is blocked and the original is %s', async (status, message) => {
    const adminFetch = vi.fn(async (path) => {
      if (path.endsWith('/preview')) return { summary: {}, validation: {} };
      if (path.endsWith('/lawn-packet')) return { packet: { id: 'lawn-packet', status } };
      if (path.endsWith('/regenerate')) return {
        packet: { id: 'new-packet', status: 'draft' }, sourcePacket: { status }, validation: { status: 'blocked' },
      };
      return { events: [] };
    });
    render(<ServiceOutlineComposerModal estimate={ESTIMATE} adminFetch={adminFetch} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Regenerate' }));
    await confirmRegeneration();
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it('a Tree & Shrub open asks for the Tree & Shrub outline, with no grass and no product cards', async () => {
    const adminFetch = fakeAdminFetch();
    render(<ServiceOutlineComposerModal estimate={{ ...ESTIMATE, outlineServiceLine: 'tree_shrub' }} adminFetch={adminFetch} onClose={() => {}} />);
    expect(screen.getByRole('heading', { name: 'Tree & Shrub service outline' })).toBeInTheDocument();
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/service-outlines/ts-packet'));
    expect(adminFetch).not.toHaveBeenCalledWith('/admin/service-outlines/lawn-packet');
    const body = previewBody(adminFetch);
    expect(body).toEqual(expect.objectContaining({ estimateId: 'estimate-1', serviceLine: 'tree_shrub', includeProductCards: false }));
    expect(body).not.toHaveProperty('turfType');
    expect(screen.queryByText('Turf type')).not.toBeInTheDocument();
    expect(screen.queryByText('Include approved product cards')).not.toBeInTheDocument();
  });

  it('a Pest Control open asks for the Pest Control outline and reads its own saved packet', async () => {
    const adminFetch = fakeAdminFetch();
    render(<ServiceOutlineComposerModal estimate={{ ...ESTIMATE, outlineServiceLine: 'pest_control' }} adminFetch={adminFetch} onClose={() => {}} />);
    expect(screen.getByRole('heading', { name: 'Pest service outline' })).toBeInTheDocument();
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/service-outlines/pest-packet'));
    expect(adminFetch).not.toHaveBeenCalledWith('/admin/service-outlines/ts-packet');
    expect(previewBody(adminFetch)).toEqual(expect.objectContaining({ serviceLine: 'pest_control', includeProductCards: false }));
    expect(screen.queryByText('Turf type')).not.toBeInTheDocument();
  });

  it('a Mosquito open asks for the Mosquito outline and reads its own saved packet', async () => {
    const adminFetch = fakeAdminFetch();
    render(<ServiceOutlineComposerModal estimate={{ ...ESTIMATE, outlineServiceLine: 'mosquito' }} adminFetch={adminFetch} onClose={() => {}} />);
    expect(screen.getByRole('heading', { name: 'Mosquito service outline' })).toBeInTheDocument();
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/service-outlines/mosquito-packet'));
    expect(adminFetch).not.toHaveBeenCalledWith('/admin/service-outlines/pest-packet');
    expect(previewBody(adminFetch)).toEqual(expect.objectContaining({ serviceLine: 'mosquito', includeProductCards: false }));
    expect(screen.queryByText('Turf type')).not.toBeInTheDocument();
  });

  it('a lawn open is the lawn composer as before', async () => {
    const adminFetch = fakeAdminFetch();
    render(<ServiceOutlineComposerModal estimate={ESTIMATE} adminFetch={adminFetch} onClose={() => {}} />);
    expect(screen.getByRole('heading', { name: 'Lawn service outline' })).toBeInTheDocument();
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/service-outlines/lawn-packet'));
    expect(previewBody(adminFetch)).not.toHaveProperty('serviceLine');
    expect(screen.getByText('Turf type')).toBeInTheDocument();
    expect(screen.getByText('Include approved product cards')).toBeInTheDocument();
  });
});
