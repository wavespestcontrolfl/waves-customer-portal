// @vitest-environment jsdom
import React, { createRef } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { AdminPortalShellContext, FieldPortalClassContext } from './fieldPortal';
import { FastCompleteFrame } from './FastCompleteParts';
import TechPhotoMarksModal from './TechPhotoMarksModal';
import TechTreatmentZoneModal from './TechTreatmentZoneModal';

vi.mock('../../hooks/useIsMobile', () => ({ default: () => false }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderFrame(props = {}, { adminShell = '', fieldClass = '' } = {}) {
  const ref = createRef();
  render(
    <AdminPortalShellContext.Provider value={adminShell}>
      <FieldPortalClassContext.Provider value={fieldClass}>
        <FastCompleteFrame
          isMobile={false}
          dialogRef={ref}
          titleId="fc-title"
          onDismiss={() => {}}
          {...props}
        >
          <h2 id="fc-title">Complete service</h2>
        </FastCompleteFrame>
      </FieldPortalClassContext.Provider>
    </AdminPortalShellContext.Provider>,
  );
  return document.querySelector('.tech-visit-surface');
}

describe('Complete Service Waves Admin V2 scoping and guardrails', () => {
  test('FastCompleteFrame opts into admin-shell-v2 only under AdminPortalShellContext, keeping /admin/today isolated', () => {
    const adminSurface = renderFrame({}, { adminShell: 'admin-shell-v2' });
    expect(adminSurface.classList.contains('admin-shell-v2')).toBe(true);
    expect(adminSurface.classList.contains('tech-field-portal')).toBe(false);
    cleanup();

    const todaySurface = renderFrame({}, { adminShell: '', fieldClass: 'tech-field-portal' });
    expect(todaySurface.classList.contains('admin-shell-v2')).toBe(false);
    expect(todaySurface.classList.contains('tech-field-portal')).toBe(true);
    cleanup();

    const standaloneSurface = renderFrame();
    expect(standaloneSurface.classList.contains('admin-shell-v2')).toBe(false);
  });

  test('the sheets show titles and buttons in sentence case', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles/tech-workflow.css'), 'utf8');
    // The one exception capitalizes the first letter of a value, not the whole of it.
    const capitals = css.split('\n').filter((line) => /uppercase/.test(line) && !line.includes('::first-letter'));
    expect(capitals).toEqual([]);
  });

  test('the confirm step names the action in yellow, and Keep editing is plain (rule 2)', () => {
    renderFrame(
      { confirmingDiscard: true, onKeepEditing: () => {}, onDiscardAndClose: () => {} },
      { adminShell: 'admin-shell-v2' },
    );
    const discardBtn = screen.getByRole('button', { name: 'Discard & close' });
    expect(discardBtn.className).toContain('ui-btn-primary');
    expect(screen.getByRole('button', { name: 'Keep editing' }).className).toContain('ui-btn-ghost');
  });

  test('TechPhotoMarksModal inherits admin-shell-v2 and Rodent inspection darkSurface mode', () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ supported: false, kinds: [], marks: [] }),
    });
    render(
      <AdminPortalShellContext.Provider value="admin-shell-v2">
        <TechPhotoMarksModal
          serviceId="svc-1"
          photo={{ s3_key: 'k1', url: 'https://example.com/a.jpg' }}
          darkSurface
          onClose={() => {}}
        />
      </AdminPortalShellContext.Provider>,
    );
    const surface = document.querySelector('.tech-visit-overlay--stacked');
    expect(surface.classList.contains('admin-shell-v2')).toBe(true);
    expect(surface.classList.contains('tech-visit-surface--dark')).toBe(true);
    expect(surface.getAttribute('data-inspection-mode')).toBe('true');
  });

  test('TechTreatmentZoneModal modal root adds admin-shell-v2 in Admin Portal and omits it on /admin/today', () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ existing: null }),
    });
    render(
      <AdminPortalShellContext.Provider value="admin-shell-v2">
        <TechTreatmentZoneModal serviceId="svc-1" customerName="Pat" onClose={() => {}} />
      </AdminPortalShellContext.Provider>,
    );
    expect(document.querySelector('.tech-tz-modal-root')?.classList.contains('admin-shell-v2')).toBe(true);
    expect(document.querySelector('.tech-field-portal.tech-treatment-zone')).toBeNull();
    cleanup();

    render(
      <AdminPortalShellContext.Provider value="">
        <FieldPortalClassContext.Provider value="tech-field-portal">
          <TechTreatmentZoneModal serviceId="svc-1" customerName="Pat" onClose={() => {}} />
        </FieldPortalClassContext.Provider>
      </AdminPortalShellContext.Provider>,
    );
    const root = document.querySelector('.tech-tz-modal-root');
    expect(root?.classList.contains('admin-shell-v2')).toBe(false);
    expect(root?.classList.contains('tech-field-portal')).toBe(true);
    expect(root.querySelector('[role="dialog"].tech-field-portal.tech-treatment-zone')).not.toBeNull();
  });

  test('the admin layout provides the admin portal shell class', () => {
    const layoutSrc = readFileSync(resolve(process.cwd(), 'src/components/AdminLayoutV2.jsx'), 'utf8');
    expect(layoutSrc).toMatch(/<AdminPortalShellContext\.Provider value="admin-shell-v2">/);
  });

  test('CSS ratchet: tech-workflow followup rules use variables and admin-waves stays scoped', () => {
    const techCss = readFileSync(resolve(process.cwd(), 'src/styles/tech-workflow.css'), 'utf8');
    const followupLines = techCss.split('\n').filter((line) => line.trim().startsWith('.tech-followup'));
    expect(followupLines.length).toBeGreaterThan(5);
    for (const line of followupLines) {
      expect(line).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
    }
    expect(techCss).toMatch(/\.tech-wrapup\s*\{[\s\S]*--tech-selected-bg:/);
    expect(techCss).toMatch(/\.tech-wrapup\s*\{[\s\S]*--tech-selected-fg:/);

    const wavesCss = readFileSync(resolve(process.cwd(), 'src/styles/admin-waves.css'), 'utf8');
    expect(wavesCss).toContain('.admin-shell-v2.tech-visit-surface:not(.tech-visit-surface--dark)');
    expect(wavesCss).toContain('.admin-shell-v2.tech-visit-surface.tech-visit-surface--dark');
    expect(wavesCss).toContain('--tech-cta-disabled-bg:');
    expect(wavesCss).not.toMatch(/!important/);

    const tzSrc = readFileSync(resolve(process.cwd(), 'src/components/tech/TechTreatmentZoneModal.jsx'), 'utf8');
    expect(tzSrc).not.toContain('${T.red}22');
  });
});
