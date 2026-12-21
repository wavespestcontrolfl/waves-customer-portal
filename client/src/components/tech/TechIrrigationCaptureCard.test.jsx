// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import TechIrrigationCaptureCard from './TechIrrigationCaptureCard';

const SERVICE = { id: 'svc-1', customerId: 'cust-1' };

describe('TechIrrigationCaptureCard', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows only Inches per week then Minutes per zone (no head type select)', () => {
    const request = vi.fn().mockResolvedValue({ ok: true, updated: ['irrigation_inches_per_week'] });
    render(<TechIrrigationCaptureCard service={SERVICE} request={request} />);

    fireEvent.click(screen.getByRole('button', { name: /Sprinkler settings \(optional\)/i }));

    const labels = Array.from(document.querySelectorAll('label')).map((el) => el.textContent.trim());
    expect(labels).toEqual(['Inches per week', 'Minutes per zone']);
    expect(screen.queryByLabelText(/head type/i)).toBeNull();
    expect(document.querySelectorAll('select')).toHaveLength(0);

    const inchesInput = screen.getByLabelText('Inches per week');
    const minutesInput = screen.getByLabelText('Minutes per zone');
    expect(inchesInput).toHaveAttribute('type', 'number');
    expect(inchesInput).toHaveAttribute('step', '0.01');
    expect(inchesInput).toHaveAttribute('min', '0');
    expect(inchesInput).toHaveAttribute('max', '5');
    expect(minutesInput).toHaveAttribute('type', 'number');
    expect(minutesInput).toHaveAttribute('step', '1');
    expect(screen.getByRole('button', { name: 'Save sprinkler settings' })).toBeDisabled();
  });

  it('POSTs decimal inches and integer minutes to existing capture route without head type', async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, updated: ['irrigation_inches_per_week', 'irrigation_run_minutes'] });
    render(<TechIrrigationCaptureCard service={SERVICE} request={request} />);

    fireEvent.click(screen.getByRole('button', { name: /Sprinkler settings \(optional\)/i }));
    fireEvent.change(screen.getByLabelText('Inches per week'), { target: { value: '0.75' } });
    fireEvent.change(screen.getByLabelText('Minutes per zone'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save sprinkler settings' }));

    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(request).toHaveBeenCalledWith('/admin/lawn-assessment/irrigation-capture', {
      method: 'POST',
      body: JSON.stringify({
        customerId: 'cust-1',
        serviceId: 'svc-1',
        irrigation_inches_per_week: 0.75,
        irrigation_run_minutes: 20,
      }),
    });
    expect(await screen.findByRole('button', { name: 'Saved to customer profile' })).toBeInTheDocument();
  });

  it('omits blank fields so partial saves preserve existing portal preferences', async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, updated: ['irrigation_inches_per_week'] });
    render(<TechIrrigationCaptureCard service={SERVICE} request={request} />);

    fireEvent.click(screen.getByRole('button', { name: /Sprinkler settings \(optional\)/i }));
    fireEvent.change(screen.getByLabelText('Inches per week'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save sprinkler settings' }));

    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({
      customerId: 'cust-1',
      serviceId: 'svc-1',
      irrigation_inches_per_week: 0,
    });
  });

  it('omits inches when only minutes is entered and surfaces server errors', async () => {
    const request = vi.fn().mockRejectedValue(new Error('Customer is not eligible for weekly-inches tracking'));
    render(<TechIrrigationCaptureCard service={SERVICE} request={request} />);

    fireEvent.click(screen.getByRole('button', { name: /Sprinkler settings \(optional\)/i }));
    fireEvent.change(screen.getByLabelText('Minutes per zone'), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save sprinkler settings' }));

    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({
      customerId: 'cust-1',
      serviceId: 'svc-1',
      irrigation_run_minutes: 15,
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Customer is not eligible for weekly-inches tracking');
  });
});
