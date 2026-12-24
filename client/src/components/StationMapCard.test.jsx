// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StationMapCard, eligibleTrapIndices } from './StationMapCard';
import { resolveApiAssetUrl } from '../utils/apiAssetUrl';

// Trap-pin mode (GATE_RODENT_REPORT_REFRESH): trapping pins render as snap
// traps — wooden base, kill bar, number badge — with the caught-rat
// silhouette ONLY on capture stations. Every other program/surface keeps the
// ratified numbered-circle pins byte-for-byte (My Plan embed included, which
// never opts in).

const STATION_MAP = {
  available: true,
  program: 'trapping',
  image: { url: 'https://example.test/map.png', width: 640, height: 340 },
  attributionText: 'Map data © Google',
  summary: { total: 2, checked: 2, activity: 1, serviced: 0, inaccessible: 0 },
  stations: [
    { id: 's1', number: 1, label: null, cx: 0.25, cy: 0.5, status: 'ok' },
    { id: 's2', number: 2, label: 'Garage', cx: 0.75, cy: 0.5, status: 'activity' },
  ],
};

afterEach(cleanup);

describe('StationMapCard — trap pins', () => {
  it('renders snap-trap pins with numbers when trapPins is on for a trapping program', () => {
    const { container } = render(<StationMapCard stationMap={STATION_MAP} trapPins />);
    const pins = container.querySelectorAll('.trap-pin');
    expect(pins).toHaveLength(2);
    // number badges keep the pin numbering
    const texts = [...container.querySelectorAll('svg text')].map((node) => node.textContent);
    expect(texts).toEqual(expect.arrayContaining(['1', '2']));
    // tooltips speak "Trap", trapping legend copy is unchanged
    expect(container.querySelector('title').textContent).toContain('Trap 1');
    // armed trap: bar open; capture station: bar sprung
    expect(container.querySelectorAll('.trap-bar')).toHaveLength(2);
    expect(container.querySelectorAll('.trap-bar-snapped')).toHaveLength(1);
  });

  it('keeps the numbered-circle pins when trapPins is off, or for non-trapping programs, or the plan variant', () => {
    for (const props of [
      { stationMap: STATION_MAP },
      { stationMap: { ...STATION_MAP, program: 'rodent' }, trapPins: true },
      { stationMap: STATION_MAP, trapPins: true, variant: 'plan' },
    ]) {
      const { container, unmount } = render(<StationMapCard {...props} />);
      expect(container.querySelectorAll('.trap-pin')).toHaveLength(0);
      expect(container.querySelectorAll('svg circle').length).toBeGreaterThanOrEqual(2);
      unmount();
    }
  });

  it('summary line still reports inspected counts and captures', () => {
    const { container } = render(<StationMapCard stationMap={STATION_MAP} trapPins />);
    expect(container.textContent).toContain('2 of 2 stations inspected');
    expect(container.textContent).toContain('1 with captures recorded');
  });

  it('only armed (ok) traps are eligible for the ambient rat cycle', () => {
    // capture / inaccessible / serviced / unchecked pins carry a persisted
    // legend status — the decorative rat must never fire them (codex P2)
    expect(eligibleTrapIndices([
      { status: 'ok' },
      { status: 'activity' },
      { status: 'inaccessible' },
      { status: 'serviced' },
      { status: 'on_file' },
      { status: 'ok' },
    ])).toEqual([0, 5]);
    expect(eligibleTrapIndices([])).toEqual([]);
  });
});

// A declared trap SETUP means the pins went out on THIS visit. The default
// 'ok' status previously read "Checked — no capture" and the summary counted
// them as "inspected", both of which contradicted the same report's "Traps
// set" finding (codex P1 on #3159).
describe('StationMapCard — declared trap setup', () => {
  const SETUP_MAP = {
    ...STATION_MAP,
    initialSetup: true,
    summary: { total: 2, checked: 2, activity: 0, serviced: 0, inaccessible: 0 },
    stations: [
      { id: 's1', number: 1, label: null, cx: 0.25, cy: 0.5, status: 'ok' },
      { id: 's2', number: 2, label: 'Garage', cx: 0.75, cy: 0.5, status: 'ok' },
    ],
  };

  it('says the traps were set, never checked or inspected', () => {
    const { container } = render(<StationMapCard stationMap={SETUP_MAP} trapPins />);
    const text = container.textContent;
    expect(text).toContain('2 traps set this visit');
    expect(text).toContain('Set this visit');
    expect(text).not.toContain('inspected');
    expect(text).not.toContain('Checked — no capture');
  });

  it('a visit WITHOUT the flag keeps the ratified re-check wording', () => {
    const { container } = render(<StationMapCard stationMap={STATION_MAP} trapPins />);
    const text = container.textContent;
    expect(text).toContain('2 of 2 stations inspected');
    expect(text).not.toContain('set this visit');
  });

  it('the plan embed ignores it — that variant aggregates across visits', () => {
    const { container } = render(<StationMapCard stationMap={SETUP_MAP} variant="plan" />);
    const text = container.textContent;
    expect(text).not.toContain('set this visit');
    expect(text).toContain('inspected');
  });
});

// codex P2 round 6: the closeout autofills traps_checked from the pins but
// relinquishes the field once the tech hand-edits it, so the map's count and
// the typed count can legitimately diverge.
//
// Round 9 corrected how that divergence is handled. Withholding the setup
// flag does NOT make the map neutral — it makes it say "inspected", which on
// a declared setup is worse than saying nothing. The stage and the count are
// separate facts: the stage is declared by the tech and stands; only the
// disputed number is suppressed.
describe('StationMapCard — setup counts stay consistent', () => {
  it('counts accessible pins, not every pin', () => {
    const { container } = render(<StationMapCard trapPins stationMap={{
      ...STATION_MAP,
      initialSetup: true,
      summary: { total: 3, checked: 2, activity: 0, serviced: 0, inaccessible: 1 },
      stations: [
        { id: 's1', number: 1, label: null, cx: 0.2, cy: 0.5, status: 'ok' },
        { id: 's2', number: 2, label: null, cx: 0.5, cy: 0.5, status: 'ok' },
        { id: 's3', number: 3, label: null, cx: 0.8, cy: 0.5, status: 'inaccessible' },
      ],
    }} />);
    // 2 accessible, matching what the closeout's autofill would have written.
    expect(container.textContent).toContain('2 traps set this visit');
    expect(container.textContent).toContain('1 not accessible');
    expect(container.textContent).not.toContain('3 traps set this visit');
  });

  it('without the flag the map says nothing about setup', () => {
    const { container } = render(<StationMapCard trapPins stationMap={{
      ...STATION_MAP,
      summary: { total: 2, checked: 2, activity: 0, serviced: 0, inaccessible: 0 },
      stations: [
        { id: 's1', number: 1, label: null, cx: 0.25, cy: 0.5, status: 'ok' },
        { id: 's2', number: 2, label: null, cx: 0.75, cy: 0.5, status: 'ok' },
      ],
    }} />);
    expect(container.textContent).toContain('2 of 2 stations inspected');
    expect(container.textContent).not.toContain('set this visit');
  });

  it('a disputed count drops the number but KEEPS the setup wording', () => {
    const { container } = render(<StationMapCard trapPins stationMap={{
      ...STATION_MAP,
      initialSetup: true,
      setupCountVerified: false,
      summary: { total: 2, checked: 2, activity: 0, serviced: 0, inaccessible: 0 },
      stations: [
        { id: 's1', number: 1, label: null, cx: 0.25, cy: 0.5, status: 'ok' },
        { id: 's2', number: 2, label: null, cx: 0.75, cy: 0.5, status: 'ok' },
      ],
    }} />);
    const text = container.textContent;
    // the pins still read as placements…
    expect(text).toContain('Set this visit');
    expect(text).toContain('where the traps went out on this visit');
    // …but the map restates no count, and never claims an inspection
    expect(text).not.toContain('traps set this visit');
    expect(text).not.toContain('inspected');
    expect(text).not.toContain('Checked — no capture');
  });

  it('an older payload with no verification field keeps its count', () => {
    const { container } = render(<StationMapCard trapPins stationMap={{
      ...STATION_MAP,
      initialSetup: true,
      summary: { total: 2, checked: 2, activity: 0, serviced: 0, inaccessible: 0 },
      stations: [
        { id: 's1', number: 1, label: null, cx: 0.25, cy: 0.5, status: 'ok' },
        { id: 's2', number: 2, label: null, cx: 0.75, cy: 0.5, status: 'ok' },
      ],
    }} />);
    expect(container.textContent).toContain('2 traps set this visit');
  });
});

// Termite bait-station pin animation (always on for live termite views): the numbered
// circle pins pop in staggered and activity pins carry a pulsing halo — the
// termite report's map treatment (owner 2026-08-15). Everything else keeps
// the ratified static circles.
const TERMITE_MAP = {
  ...STATION_MAP,
  program: 'termite',
};

describe('StationMapCard — termite station pin animation', () => {
  it('animates circle pins and pulses activity stations when stationPins is on', () => {
    const { container } = render(<StationMapCard stationMap={TERMITE_MAP} stationPins />);
    const pins = container.querySelectorAll('.station-pin-pop');
    expect(pins).toHaveLength(2);
    // one activity station → exactly one pulse halo
    expect(container.querySelectorAll('.station-pulse')).toHaveLength(1);
    // the product pictures, not trap pins
    expect(container.querySelectorAll('[data-product-pin="termite"]')).toHaveLength(2);
    expect(container.querySelectorAll('.trap-pin')).toHaveLength(0);
    const texts = [...container.querySelectorAll('svg text')].map((node) => node.textContent);
    expect(texts).toEqual(expect.arrayContaining(['1', '2']));
    expect(container.querySelector('title').textContent).toContain('Station 1');
    // r62 (#3420): a Print during the stagger must not freeze undelayed
    // pins at scale(0) — the print override forces the final transform.
    const styleText = container.querySelector('style')?.textContent || '';
    expect(styleText).toContain('@media print');
    expect(styleText).toMatch(/@media print[\s\S]*\.station-pin-pop\s*\{\s*animation:\s*none;\s*transform:\s*scale\(1\)/);
  });

  it('keeps static pins when stationPins is off', () => {
    const { container } = render(<StationMapCard stationMap={TERMITE_MAP} />);
    expect(container.querySelectorAll('.station-pin-pop')).toHaveLength(0);
    expect(container.querySelectorAll('.station-pulse')).toHaveLength(0);
  });

  it('never animates the plan embed or non-termite programs', () => {
    const plan = render(<StationMapCard stationMap={TERMITE_MAP} stationPins variant="plan" />);
    expect(plan.container.querySelectorAll('.station-pin-pop')).toHaveLength(0);
    cleanup();
    const rodent = render(<StationMapCard stationMap={{ ...TERMITE_MAP, program: 'rodent' }} stationPins />);
    expect(rodent.container.querySelectorAll('.station-pin-pop')).toHaveLength(0);
    expect(rodent.container.querySelectorAll('.station-pulse')).toHaveLength(0);
  });
});

describe('StationMapCard — product pictures', () => {
  const pinsOf = (program, variant) => render(<StationMapCard stationMap={{ ...STATION_MAP, program }} variant={variant} />).container;

  it('draws termite and rodent stations as the product, on the report and on My Plan', () => {
    for (const program of ['termite', 'rodent']) {
      for (const variant of ['report', 'plan']) {
        const container = pinsOf(program, variant);
        expect(container.querySelectorAll(`[data-product-pin="${program}"] image`)).toHaveLength(2);
        cleanup();
      }
    }
  });

  it('outlines each station in its status color, the same color and mark the legend shows', () => {
    const container = pinsOf('rodent');
    const outlines = [...container.querySelectorAll('[data-product-pin] polygon:nth-of-type(2)')].map((node) => node.getAttribute('stroke'));
    expect(outlines).toEqual(['#10B981', '#DC2626']);
    const legend = [...container.querySelectorAll('span[aria-hidden="true"]')].map((node) => node.style.background);
    expect(legend).toEqual(['rgb(16, 185, 129)', 'rgb(220, 38, 38)']);
    // An exception reads without color too; a checked station carries no mark.
    expect([...container.querySelectorAll('[data-status-mark]')].map((node) => node.dataset.statusMark)).toEqual(['activity']);
    expect([...container.querySelectorAll('[data-legend-mark]')].map((node) => node.dataset.legendMark)).toEqual(['activity']);
  });

  it('keeps the trap drawing for traps', () => {
    const { container } = render(<StationMapCard stationMap={STATION_MAP} trapPins />);
    expect(container.querySelectorAll('[data-product-pin]')).toHaveLength(0);
    expect(container.querySelectorAll('.trap-pin')).toHaveLength(2);
  });
});

describe('StationMapCard — signed map proxy path', () => {
  it('renders the server-provided /api/public/map-image path as the map image (same-origin default)', () => {
    const path = '/api/public/map-image/v1.abc.def';
    const { container } = render(<StationMapCard stationMap={{ ...STATION_MAP, image: { ...STATION_MAP.image, url: path } }} />);
    const image = container.querySelector('svg image');
    expect(image.getAttribute('href')).toBe(resolveApiAssetUrl(path));
    expect(container.innerHTML).not.toMatch(/maps\.googleapis\.com|key=/);
  });

  it('rebases the proxy path onto a separate API origin (VITE_API_URL builds)', () => {
    expect(resolveApiAssetUrl('/api/public/map-image/v1.abc.def', 'https://api.example.test/api'))
      .toBe('https://api.example.test/api/public/map-image/v1.abc.def');
  });
});

describe('StationMapCard — image error hook', () => {
  it('reports a map image that fails to load (expired signed link) to the caller', () => {
    const onImageError = vi.fn();
    const { container } = render(<StationMapCard stationMap={STATION_MAP} onImageError={onImageError} />);
    fireEvent.error(container.querySelector('svg image'));
    expect(onImageError).toHaveBeenCalledTimes(1);
  });
});

describe('StationMapCard — phone-tappable station & trap pins', () => {
  it('shows recorded station details in an inline pill on tap and dismisses on second tap or close', () => {
    const { container, getByRole, getByTestId, queryByTestId } = render(
      <StationMapCard stationMap={STATION_MAP} trapPins />,
    );
    expect(container.querySelector('svg')).toHaveAttribute('role', 'group');
    expect(queryByTestId('station-pin-detail')).toBeNull();

    const trap2 = getByRole('button', { name: /Trap 2 — Garage: Capture recorded/ });
    fireEvent.click(trap2);
    expect(getByTestId('station-pin-detail')).toHaveTextContent('Trap #2 — Garage · Capture recorded');

    fireEvent.click(getByRole('button', { name: 'Close pin details' }));
    expect(queryByTestId('station-pin-detail')).toBeNull();
  });

  it('supports keyboard selection on numbered termite and rodent bait pins', () => {
    const { getByRole, getByTestId, queryByTestId } = render(
      <StationMapCard stationMap={TERMITE_MAP} stationPins />,
    );
    const pin1 = getByRole('button', { name: /Station 1: Checked — no activity/ });
    fireEvent.keyDown(pin1, { key: 'Enter' });
    expect(getByTestId('station-pin-detail')).toHaveTextContent('Station #1 · Checked — no activity');
    fireEvent.keyDown(pin1, { key: ' ' });
    expect(queryByTestId('station-pin-detail')).toBeNull();
  });
});

describe('StationMapCard on the visit that installed the bait stations', () => {
  const map = {
    ...STATION_MAP, program: 'termite', installed: true, summary: { total: 2, checked: 2, activity: 0, serviced: 0, inaccessible: 0 },
    stations: STATION_MAP.stations.map((station) => ({ ...station, status: 'ok' })),
  };
  it('says installed, never inspected or checked; My Plan keeps its own words', () => {
    const { container, unmount } = render(<StationMapCard stationMap={map} />);
    expect(container.textContent).toContain('2 stations installed this visit');
    expect(container.textContent).toContain('Installed this visit');
    expect(container.textContent).not.toMatch(/inspected|checked/i);
    unmount();
    expect(render(<StationMapCard stationMap={map} variant="plan" />).container.textContent).not.toContain('installed this visit');
  });
});
