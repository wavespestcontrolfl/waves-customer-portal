// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../../lib/adminAuth', () => ({ getAdminAuthToken: () => 'test-token' }));
vi.mock('../../utils/imageCompression', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    encodeJpegDataUrl: vi.fn(async () => 'data:image/jpeg;base64,c2hydW5r'),
  };
});

import TechLawnDiagnosticPage from './TechLawnDiagnosticPage';
import { encodeJpegDataUrl, SERVICE_PHOTO_PRESET } from '../../utils/imageCompression';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('TechLawnDiagnosticPage', () => {
  it('renders the capture step with analyze disabled until a photo is added', () => {
    render(<MemoryRouter><TechLawnDiagnosticPage /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: /lawn diagnostic/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add photo/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /analyze lawn/i })).toBeDisabled();
  });

  it('reveals prospect contact + address fields when expanded', () => {
    render(<MemoryRouter><TechLawnDiagnosticPage /></MemoryRouter>);
    const toggle = screen.getByRole('button', { name: /prospect details/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('textbox', { name: 'City' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Name')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Email')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Street address')).toBeInTheDocument();
  });

  it('shrinks selected lawn photos sequentially through the shared 1600px JPEG 0.82 pipeline', async () => {
    const { container } = render(<MemoryRouter><TechLawnDiagnosticPage /></MemoryRouter>);
    const input = container.querySelector('input[type="file"]');
    const photoA = new File(['aaa'], 'lawn-1.jpg', { type: 'image/jpeg' });
    const photoB = new File(['bbb'], 'lawn-2.jpg', { type: 'image/jpeg' });
    fireEvent.change(input, { target: { files: [photoA, photoB] } });

    await waitFor(() => expect(screen.getByRole('button', { name: /analyze lawn/i })).toBeEnabled());
    expect(encodeJpegDataUrl).toHaveBeenCalledTimes(2);
    expect(encodeJpegDataUrl).toHaveBeenNthCalledWith(1, photoA, {
      maxEdge: SERVICE_PHOTO_PRESET.maxEdge,
      quality: SERVICE_PHOTO_PRESET.quality,
    });
    expect(encodeJpegDataUrl).toHaveBeenNthCalledWith(2, photoB, {
      maxEdge: SERVICE_PHOTO_PRESET.maxEdge,
      quality: SERVICE_PHOTO_PRESET.quality,
    });
  });
});
