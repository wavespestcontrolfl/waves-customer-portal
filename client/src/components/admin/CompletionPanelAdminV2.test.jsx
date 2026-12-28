// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { AdminPortalShellContext, FieldPortalClassContext } from '../tech/fieldPortal';
import VisitCloseoutSheet from './VisitCloseoutSheet';

vi.mock('../../hooks/useVisitCloseout', () => ({
  useCloseoutLoad: () => ({
    visit: {
      packet: null,
      summaryRevoked: false,
      canRevokeSummary: false,
    },
    services: [{ id: 'svc-1', serviceType: 'Bora-Care', customerName: 'Pat Jones' }],
    draft: { forms: { 'svc-1': { body: { visitOutcome: 'completed' } } } },
    error: '',
    setDraft: vi.fn(),
    setError: vi.fn(),
    retry: vi.fn(),
  }),
  useCloseoutSend: () => ({
    busy: false,
    ready: false,
    result: null,
    submit: vi.fn(),
    revokeSummary: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Full CompletionPanel and VisitCloseoutSheet Waves Admin V2 scoping', () => {
  test('VisitCloseoutSheet opts into admin-shell-v2 inside Admin Portal and stays isolated on /admin/today', () => {
    render(
      <AdminPortalShellContext.Provider value="admin-shell-v2">
        <VisitCloseoutSheet visitId="v-1" products={[]} operatorId="op-1" onClose={() => {}} />
      </AdminPortalShellContext.Provider>,
    );
    const adminPanel = document.querySelector('.waves-visit-closeout-sheet');
    expect(adminPanel).not.toBeNull();
    expect(adminPanel.classList.contains('admin-shell-v2')).toBe(true);
    expect(adminPanel.classList.contains('tech-field-portal')).toBe(false);
    cleanup();

    render(
      <AdminPortalShellContext.Provider value="">
        <FieldPortalClassContext.Provider value="tech-field-portal">
          <VisitCloseoutSheet visitId="v-1" products={[]} operatorId="op-1" onClose={() => {}} />
        </FieldPortalClassContext.Provider>
      </AdminPortalShellContext.Provider>,
    );
    const fieldPanel = document.querySelector('.waves-visit-closeout-sheet');
    expect(fieldPanel).not.toBeNull();
    expect(fieldPanel.classList.contains('admin-shell-v2')).toBe(false);
    expect(fieldPanel.classList.contains('tech-field-portal')).toBe(true);
  });

  test('CompletionPanel eliminates alpha-concatenated palette hexes and wires waves-complete-panel', () => {
    const scheduleSrc = readFileSync(resolve(process.cwd(), 'src/pages/admin/SchedulePage.jsx'), 'utf8');
    expect(scheduleSrc).toContain('waves-complete-panel');
    expect(scheduleSrc).not.toMatch(/D\.(?:teal|green|amber|red|bg)\s*\+\s*["'][0-9a-fA-F]{2}["']/);
    expect(scheduleSrc).not.toMatch(/\$\{D\.(?:teal|green)\}[0-9a-fA-F]{2}/);
    expect(scheduleSrc).not.toMatch(/M\.(?:warn|err)\s*\+\s*["'][0-9a-fA-F]{2}["']/);
    expect(scheduleSrc).not.toContain('rgba(250,250,250,0.96)');
    // In the panel the yellow ink sits on the finish button only; the recap cards pair it with the yellow fill.
    expect(scheduleSrc.match(/\bM\.actionFg/g)).toHaveLength(1);
    const recapInk = scheduleSrc.match(/\bCP_M\.actionFg/g).length;
    expect(scheduleSrc.match(/CP_M\.actionBg, (?:color: )?CP_M\.actionFg/g)).toHaveLength(recapInk);

    const wavesCss = readFileSync(resolve(process.cwd(), 'src/styles/admin-waves.css'), 'utf8');
    expect(wavesCss).toContain('.admin-shell-v2.waves-complete-panel');
    expect(wavesCss).toContain('html.admin-app[data-admin-theme="dark"] .admin-shell-v2.waves-complete-panel');
    expect(wavesCss).toContain('.admin-shell-v2.waves-visit-closeout-sheet');
    expect(wavesCss).not.toMatch(/!important/);
  });
});
