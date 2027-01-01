// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EditDocumentDialog, UploadDocumentDialog } from './staff/DocumentForms';
import { API_BASE, adminFetch } from './staff/staffShared';
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

vi.mock('./staff/staffShared', async (importOriginal) => ({ ...(await importOriginal()), adminFetch: vi.fn() }));

// The document dialogs send what the old inline forms sent. Synthetic names and files only.
const TECHS = [{ id: 't1', name: 'Sample Alpha' }];
const pdf = () => new File(['x'], 'Vehicle policy.pdf', { type: 'application/pdf' });

function renderUpload() {
  const props = { techs: TECHS, onClose: vi.fn(), onUploaded: vi.fn(), showToast: vi.fn() };
  render(<UploadDocumentDialog {...props} />);
  return props;
}

describe('Upload document dialog', () => {
  beforeEach(() => localStorage.setItem('waves_admin_token', 'synthetic-token'));
  afterEach(() => {
  _resetAdminReadCacheForTests();
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('waits for a file, takes its name as the title, and sends the form', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    vi.stubGlobal('fetch', fetchMock);
    const props = renderUpload();
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('File'), { target: { files: [pdf()] } });
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Vehicle policy');
    expect(screen.getByText('Vehicle policy.pdf (1 B)')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Assigned to'), { target: { value: 't1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${API_BASE}/admin/timetracking/documents/upload`);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ Authorization: 'Bearer synthetic-token' });
    expect(init.body.get('file').name).toBe('Vehicle policy.pdf');
    expect(init.body.get('title')).toBe('Vehicle policy');
    expect(init.body.get('category')).toBe('general');
    expect(init.body.get('technicianId')).toBe('t1');
    expect(init.body.has('expirationDate')).toBe(false);
    expect(props.showToast).toHaveBeenCalledWith('Document uploaded');
    expect(props.onUploaded).toHaveBeenCalledTimes(1);
  });

  it("keeps the dialog open with the server's words when the upload fails", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 413, json: async () => ({ error: 'File too large' }) })));
    const props = renderUpload();
    fireEvent.change(screen.getByLabelText('File'), { target: { files: [pdf()] } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(props.showToast).toHaveBeenCalledWith('Upload failed: File too large'));
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Upload' })).toBeEnabled();
  });

  it('names the status when the failed response is not JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('not JSON'); } })));
    const props = renderUpload();
    fireEvent.change(screen.getByLabelText('File'), { target: { files: [pdf()] } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(props.showToast).toHaveBeenCalledWith('Upload failed: The server had a problem. This may have gone through, so check first.'));
  });
});

describe('Edit document dialog', () => {
  afterEach(() => {
    cleanup();
    adminFetch.mockReset();
  });

  it('opens with the stored values and saves the edited form', async () => {
    adminFetch.mockResolvedValue({});
    const props = { techs: TECHS, onClose: vi.fn(), onSaved: vi.fn(), showToast: vi.fn() };
    const doc = { id: 'd1', title: 'Vehicle policy', category: 'policy', description: null, technician_id: 't1', expiration_date: '2027-01-31T00:00:00.000Z' };
    render(<EditDocumentDialog doc={doc} {...props} />);
    expect(screen.getByLabelText('Category')).toHaveValue('policy');
    expect(screen.getByLabelText('Assigned to')).toHaveValue('t1');
    expect(screen.getByLabelText('Expires')).toHaveValue('2027-01-31');
    fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Vehicle policy 2027' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));
    expect(adminFetch).toHaveBeenCalledWith('/admin/timetracking/documents/d1', {
      method: 'PUT',
      body: JSON.stringify({ title: 'Vehicle policy 2027', category: 'policy', description: '', technicianId: 't1', expirationDate: '2027-01-31' }),
    });
    expect(props.showToast).toHaveBeenCalledWith('Document updated');
    expect(props.onSaved).toHaveBeenCalledTimes(1);
  });

  it('an insurance file picks its vehicle, and a file of another category sends none', async () => {
    adminFetch.mockImplementation(async (path) => (path.startsWith('/admin/equipment/') ? { equipment: [{ id: 'v1', name: 'Sample van', status: 'active' }, { id: 'v2', name: 'Sold van', status: 'sold' }] } : {}));
    const doc = { id: 'd1', title: 'Card', category: 'general', description: null, technician_id: null, expiration_date: null };
    render(<EditDocumentDialog doc={doc} techs={TECHS} onClose={vi.fn()} onSaved={vi.fn()} showToast={vi.fn()} />);
    expect(screen.queryByLabelText('Vehicle')).toBeNull();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'insurance' } });
    expect(await screen.findByRole('option', { name: 'Sample van' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Sold van' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Vehicle'), { target: { value: 'v1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(adminFetch).toHaveBeenLastCalledWith('/admin/timetracking/documents/d1', expect.objectContaining({ method: 'PUT' })));
    expect(JSON.parse(adminFetch.mock.lastCall[1].body)).toMatchObject({ category: 'insurance', vehicleId: 'v1' });
  });

  it('keeps the saved vehicle when the list does not hold it', async () => {
    adminFetch.mockResolvedValue({ equipment: [] });
    const doc = { id: 'd1', title: 'Card', category: 'insurance', equipment_id: 'v9', vehicle_name: 'Old van' };
    render(<EditDocumentDialog doc={doc} techs={TECHS} onClose={vi.fn()} onSaved={vi.fn()} showToast={vi.fn()} />);
    expect(screen.getByLabelText('Vehicle')).toHaveValue('v9');
    expect(screen.getByRole('option', { name: 'Old van' })).toBeInTheDocument();
  });
});
