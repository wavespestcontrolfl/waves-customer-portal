// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CaptureButtons } from './VisitCapture';

const PATH = '/admin/social-videos/visits/v1/clip';
const CLIP = { id: 'c1', url: 'https://storage.test/c1.mov', removable: true };
const file = new File(['a clip'], 'clip.mov', { type: 'video/quicktime' });
const refused = (status, message) => Object.assign(new Error(message), { status });
const pick = (picked = file) => fireEvent.change(screen.getByLabelText('Clip file'), { target: { files: [picked] } });
const show = async (request) => {
  const view = render(<CaptureButtons capture={{ enabled: false, visit: { serviceId: 'v1', request } }} />);
  await act(async () => {});
  return view;
};
const addButton = () => screen.queryByRole('button', { name: 'Clip' });

afterEach(cleanup);

describe('the clip on Complete service', () => {
  it('shows nothing while the gate is off', async () => {
    const { container } = await show(vi.fn().mockRejectedValue(refused(404, 'Not found')));
    expect(container).toBeEmptyDOMElement();
  });

  it('uploads the picked video, shows it and takes it off', async () => {
    const request = vi.fn(async (_path, options) => (options?.method === 'DELETE' ? { ok: true } : { clip: options ? CLIP : null }));
    await show(request);
    expect(addButton()).toBeEnabled();
    await act(async () => pick());
    expect(request).toHaveBeenLastCalledWith(PATH, { method: 'POST', headers: { 'Content-Type': 'video/quicktime' }, body: file });
    expect(screen.getByLabelText('Clip')).toHaveAttribute('src', `${CLIP.url}#t=0.1`);
    expect(addButton()).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove clip' })));
    expect(request).toHaveBeenLastCalledWith(`${PATH}/c1`, { method: 'DELETE' });
    expect(addButton()).toBeEnabled();
  });

  it('says an upload failed and sends the same video again on Retry', async () => {
    const request = vi.fn().mockResolvedValueOnce({ clip: null }).mockRejectedValueOnce(new Error('Load failed')).mockResolvedValueOnce({ clip: CLIP });
    await show(request);
    await act(async () => pick());
    expect(screen.getByRole('alert')).toHaveTextContent('The clip did not upload.');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
    expect(request.mock.lastCall[1].body).toBe(file);
    expect(screen.getByLabelText('Clip')).toBeInTheDocument();
  });

  it('says why the server refused, and refuses a video that is too large before sending it', async () => {
    const request = vi.fn().mockResolvedValueOnce({ clip: null }).mockRejectedValueOnce(refused(415, 'Pick an MP4 or MOV video.'));
    await show(request);
    await act(async () => pick());
    expect(screen.getByRole('alert')).toHaveTextContent('Pick an MP4 or MOV video.');
    const huge = new File(['x'], 'huge.mov', { type: 'video/quicktime' });
    Object.defineProperty(huge, 'size', { value: 101 * 1024 * 1024 });
    await act(async () => pick(huge));
    expect(screen.getByRole('alert')).toHaveTextContent('too large');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('picks a running upload back up after the technician leaves the step and returns', async () => {
    let finish;
    const request = vi.fn().mockResolvedValueOnce({ clip: null }).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const { unmount } = await show(request);
    await act(async () => pick());
    unmount();
    await show(request);
    expect(screen.getByRole('button', { name: 'Uploading' })).toBeDisabled();
    await act(async () => finish({ clip: CLIP }));
    expect(screen.getByLabelText('Clip')).toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('stands beside Video and Photos', async () => {
    render(<CaptureButtons capture={{ enabled: true, visit: { serviceId: 'v1', request: async () => ({ clip: null }) } }} />);
    await act(async () => {});
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Video', 'Photos', 'Clip']);
  });
});
