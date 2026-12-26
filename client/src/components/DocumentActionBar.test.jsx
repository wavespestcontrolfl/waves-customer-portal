// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DocumentActionBar from './DocumentActionBar';

const shell = vi.hoisted(() => ({ native: false, plugins: false, session: false, viewer: false }));
vi.mock('../native/platform', () => ({ hasSessionToken: () => shell.session, isNativeApp: () => shell.native, isInAppReportViewer: () => shell.viewer }));
vi.mock('../native/nativeFile', () => ({
  isNativeApp: () => shell.native,
  canSaveNative: () => shell.native && shell.plugins,
  canShareNative: () => shell.native && shell.plugins,
  saveUrlNative: vi.fn(async () => true),
  shareUrlNative: vi.fn(async () => true),
}));

afterEach(cleanup);

// Regression: in an app built before the Filesystem/Share plugins (2026-07-07)
// Download PDF was a bare <a download> that covered the app with the PDF and
// left no way back.
describe('DocumentActionBar Download PDF', () => {
  it.each([
    ['a web browser shows it', false, false, true],
    ['the current app shows it', true, true, true],
    ['an app built before the save plugins hides it', true, false, false],
  ])('%s', (_label, native, plugins, shown) => {
    shell.native = native;
    shell.plugins = plugins;
    render(<DocumentActionBar pdfUrl="/api/service-outlines/tok/pdf" />);
    const download = screen.queryByRole('link', { name: 'Download PDF' });
    if (shown) expect(download).toBeInTheDocument();
    else expect(download).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Portal Login' })).toBeInTheDocument();
  });
});

describe('DocumentActionBar account link', () => {
  it('says Portal Login and goes to /login with no customer session', () => {
    shell.session = false;
    render(<DocumentActionBar pdfUrl="/x.pdf" />);
    expect(screen.getByRole('link', { name: 'Portal Login' })).toHaveAttribute('href', '/login');
    expect(screen.queryByRole('link', { name: 'My account' })).toBeNull();
  });

  it('says My account and goes to / for a signed-in customer', () => {
    shell.session = true;
    render(<DocumentActionBar pdfUrl="/x.pdf" />);
    expect(screen.getByRole('link', { name: 'My account' })).toHaveAttribute('href', '/');
    expect(screen.queryByRole('link', { name: 'Portal Login' })).toBeNull();
    shell.session = false;
  });

  it('leaves out the account link and Print inside the app\'s report viewer', () => {
    shell.viewer = true;
    render(<DocumentActionBar pdfUrl="/x.pdf" />);
    expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument();
    for (const name of ['Portal Login', 'My account', 'Print']) expect(screen.queryByLabelText(name)).toBeNull();
    shell.viewer = false;
  });
});
