// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PriceCard from '../components/estimate/PriceCard';
import {
  MeasurementReviewSheet,
  TREE_SHRUB_REVIEW_CHIPS,
  parseOptionalPalmCountInput,
  treeShrubBasisSummary,
} from './EstimateViewPage';

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Tree & Shrub measurement-review helpers', () => {
  it('formats sheet summary for beds + palms, beds-only, and palms-only', () => {
    expect(treeShrubBasisSummary({
      scope: 'tree_shrub',
      label: 'Plant beds',
      value: 'about 600 sq ft',
      bedAreaSqFt: 620,
      palmCount: 8,
    })).toBe('We priced 8 palms and about 600 sq ft of plant beds.');

    expect(treeShrubBasisSummary({
      scope: 'tree_shrub',
      label: 'Plant beds',
      value: 'about 600 sq ft',
      bedAreaSqFt: 600,
      palmCount: null,
    })).toBe('We priced about 600 sq ft of plant beds.');

    expect(treeShrubBasisSummary({
      scope: 'tree_shrub',
      label: 'Palms',
      value: '1 palm',
      bedAreaSqFt: null,
      palmCount: 1,
    })).toBe('We priced 1 palm.');
  });

  it('parses optional palm count strictly from 0 to 200 without the falsy-zero bug', () => {
    expect(parseOptionalPalmCountInput('')).toEqual({ value: null, invalid: false });
    expect(parseOptionalPalmCountInput('   ')).toEqual({ value: null, invalid: false });
    expect(parseOptionalPalmCountInput('0')).toEqual({ value: 0, invalid: false });
    expect(parseOptionalPalmCountInput('200')).toEqual({ value: 200, invalid: false });
    expect(parseOptionalPalmCountInput('201')).toEqual({ value: null, invalid: true });
    expect(parseOptionalPalmCountInput('-1')).toEqual({ value: null, invalid: true });
    expect(parseOptionalPalmCountInput('abc')).toEqual({ value: null, invalid: true });
  });
});

describe('PriceCard — Tree & Shrub measuredBasis', () => {
  it('renders plant beds basis + quiet link beside the palm inclusion bullet without repeating palm count on the basis line', () => {
    const onChallenge = vi.fn();
    render(
      <PriceCard
        frequency={{
          key: 'bi_monthly',
          monthly: 45,
          perTreatment: 90,
          visitsPerYear: 6,
          serviceCategory: 'tree_shrub',
          palmCount: 8,
          perServiceTreatments: [{
            service: 'tree_shrub',
            label: 'Tree & Shrub Care',
            displayPrice: 90,
            visitsPerYear: 6,
            palmCount: 8,
          }],
        }}
        measuredBasis={{
          scope: 'tree_shrub',
          label: 'Plant beds',
          value: 'about 600 sq ft',
          source: 'Our estimate for your property',
          bedAreaSqFt: 620,
          palmCount: 8,
        }}
        onMeasurementChallenge={onChallenge}
      />
    );

    expect(screen.getByText(/Plant beds:/i)).toBeInTheDocument();
    expect(screen.getByText('about 600 sq ft')).toBeInTheDocument();
    expect(screen.getByText(/Our estimate for your property/i)).toBeInTheDocument();
    expect(screen.getByText(/Includes care for your 8 palms/i)).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: 'Does this look off?' });
    fireEvent.click(btn);
    expect(onChallenge).toHaveBeenCalledTimes(1);
  });
});

describe('MeasurementReviewSheet', () => {
  it('submits tree_shrub scope with reportedPalmCount 0 alone (no chip or note required)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, deduped: false }),
    });

    render(
      <MeasurementReviewSheet
        token="tok-ts-1"
        measuredBasis={{
          scope: 'tree_shrub',
          label: 'Plant beds',
          value: 'about 600 sq ft',
          source: 'Our estimate for your property',
          bedAreaSqFt: 620,
          palmCount: 8,
        }}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByText('Do the palms or plant beds look off?')).toBeInTheDocument();
    expect(screen.getByText('We priced 8 palms and about 600 sq ft of plant beds.')).toBeInTheDocument();
    for (const chip of TREE_SHRUB_REVIEW_CHIPS) {
      expect(screen.getByRole('button', { name: chip.label })).toBeInTheDocument();
    }

    const submitBtn = screen.getByRole('button', { name: 'Request re-check' });
    expect(submitBtn).toBeDisabled();

    const palmInput = screen.getByLabelText('How many palms do you have? (optional)');
    fireEvent.change(palmInput, { target: { value: '999' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a whole number from 0 to 200.');
    expect(submitBtn).toBeDisabled();

    fireEvent.change(palmInput, { target: { value: '0' } });
    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toContain('/estimates/tok-ts-1/measurement-review');
    expect(JSON.parse(init.body)).toEqual({
      scope: 'tree_shrub',
      reasons: [],
      reportedPalmCount: 0,
    });
    await waitFor(() => {
      expect(screen.getByText(/we’ll re-check your palms and plant beds/i)).toBeInTheDocument();
    });
  });

  it('omits reportedPalmCount when left blank and submits selected tree_shrub chip', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, deduped: false }),
    });

    render(
      <MeasurementReviewSheet
        token="tok-ts-2"
        measuredBasis={{
          scope: 'tree_shrub',
          label: 'Plant beds',
          value: 'about 600 sq ft',
          source: 'Our estimate for your property',
          bedAreaSqFt: 600,
          palmCount: null,
        }}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByText('We priced about 600 sq ft of plant beds.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Plant beds look smaller' }));
    fireEvent.click(screen.getByRole('button', { name: 'Request re-check' }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual({
      scope: 'tree_shrub',
      reasons: ['smaller_beds'],
    });
  });

  it('keeps the lawn review sheet copy, chips, and payload unchanged', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, deduped: false }),
    });

    render(
      <MeasurementReviewSheet
        token="tok-lawn-1"
        measuredBasis={{
          label: 'Treatable lawn',
          value: '7,500 sq ft',
          source: 'AI satellite measurement',
        }}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByText('Does the lawn size look off?')).toBeInTheDocument();
    expect(screen.queryByLabelText('How many palms do you have? (optional)')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: "It's bigger than that" }));
    fireEvent.click(screen.getByRole('button', { name: 'Request re-measure' }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual({
      scope: 'lawn',
      reasons: ['bigger'],
    });
  });

  it('tells the customer explicitly when a deduped open request was not overwritten', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, deduped: true }),
    });

    render(
      <MeasurementReviewSheet
        token="tok-ts-dupe"
        measuredBasis={{
          scope: 'tree_shrub',
          label: 'Plant beds',
          value: 'about 600 sq ft',
          source: 'Our estimate for your property',
          bedAreaSqFt: 600,
          palmCount: 5,
        }}
        onClose={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText('How many palms do you have? (optional)'), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request re-check' }));

    await waitFor(() => {
      expect(screen.getByText('We already have your re-check request')).toBeInTheDocument();
      expect(screen.getByText(/was not overwritten/i)).toBeInTheDocument();
    });
  });
});
