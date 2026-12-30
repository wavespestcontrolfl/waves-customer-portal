import React from 'react';
import BrandFooter from '../BrandFooter';
import HelpPhoneLink from './HelpPhoneLink';
import HeaderStoreLinks from './HeaderStoreLinks';
import { HeaderBackToAccount } from './BackToAccount';
import TrustFooter from './TrustFooter';
import { WavesShellContext } from './WavesShellContext';
import { isInAppReportViewer, isNativeApp } from '../../native/platform';

// Page chrome for customer + admin surfaces.
//
// Top bar layout (owner spec 2026-07-06): App Store / Google Play icon
// links on the LEFT, Waves logo CENTERED, phone CTA on the RIGHT.
//
// variant="customer" → standard top bar; ONE shell-owned footer landmark =
//                      BrandFooter identity block + TrustFooter legal lines,
//                      identical on every page (owner 2026-09-03: the
//                      universal footer) — pages never mount their own.
// variant="admin"    → neutral tone, stripped footer ("Internal system ...").
// topBar="solid"     → surface-on-page top bar (default).
// In the app's own report viewer the viewer has the only bar (owner 2026-12-26).
// topBar="transparent" → transparent top bar for /login video hero; phone
//                        reverses to white.
// native + signed in → a "My account" control in the left slot (BackToAccount).
// locked             → hand-off mode (Book at the Table): the owner has handed
//                      his phone to a customer, so nothing in the chrome may
//                      leave the page. The header keeps only the logo, and the
//                      footer drops the brand block and shows its lines as text.
const WAVES_SHELL_STYLES = `
  .waves-shell-nav {
    width: min(100%, 1120px);
    margin: 0 auto;
    padding: 8px calc(16px + env(safe-area-inset-right, 0px)) 8px calc(16px + env(safe-area-inset-left, 0px));
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    box-sizing: border-box;
    position: relative;
    min-height: 60px;
  }
  .waves-shell-logo {
    height: 36px;
    width: auto;
    display: block;
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    pointer-events: none;
  }
  .waves-shell-icon-row {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    position: relative;
    z-index: 1;
  }
  .waves-shell-icon-link {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 44px;
    min-height: 44px;
    padding: 10px 8px;
    margin: 0;
    box-sizing: border-box;
    line-height: 1;
    text-decoration: none;
  }
  .waves-shell-right {
    margin-left: auto;
  }
  .waves-shell-nav[data-in-app] > * { order: 1; }
  .waves-shell-nav[data-in-app] > .waves-shell-logo { order: 2; position: static; transform: none; margin: 0 auto 0 10px; }
  .waves-shell-nav[data-in-app] > .waves-shell-right { order: 3; }
  @media (max-width: 420px) {
    .waves-shell-nav {
      padding-left: calc(4px + env(safe-area-inset-left, 0px));
      padding-right: calc(4px + env(safe-area-inset-right, 0px));
      gap: 4px;
    }
    .waves-shell-nav > :not(.waves-shell-logo):not(.waves-shell-right) {
      order: 1;
    }
    .waves-shell-logo {
      height: 28px;
      position: static;
      left: auto;
      transform: none;
      order: 2;
      margin: 0 auto;
      flex-shrink: 0;
    }
    .waves-shell-right {
      order: 3;
      margin-left: 0;
    }
    .waves-shell-icon-row {
      gap: 0;
    }
    .waves-shell-icon-link {
      min-width: 44px;
      min-height: 44px;
      padding: 10px 6px;
    }
  }
`;

// In the app (owner 2026-12-26) the bar is glass like the account's own bar, with
// the logo on the left: there are no store links there to balance it.
function ShellTopBar({ isTransparent, locked }) {
  const inApp = isNativeApp() && !isTransparent;
  const tone = isTransparent ? 'light' : 'dark';
  const topBarStyle = {
    // Sticky (owner 2026-07-06) — the bar stays pinned while scrolling.
    position: isTransparent ? 'absolute' : 'sticky',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 10,
    background: isTransparent ? 'transparent' : 'var(--surface)',
    borderBottom: isTransparent ? 'none' : '1px solid var(--border)',
    // viewport-fit=cover: keep the bar's content below a notch/status bar.
    paddingTop: 'env(safe-area-inset-top, 0px)',
  };
  return (
    // data-waves-shell-header: EstimateGlassTheme's classify walker must NOT
    // pill-compact the standard shell bar (it hides the icon row behind the logo).
    <header data-waves-shell-header="" data-glass={inApp ? 'soft' : undefined} style={topBarStyle}>
      <style>{WAVES_SHELL_STYLES}</style>
      <nav aria-label="Waves" className="waves-shell-nav" data-in-app={inApp || undefined}>
        {/* Logo first in DOM so reading order matches the visual
            hierarchy; absolute positioning keeps the flex layout of the
            in-flow store links + phone CTA unchanged. */}
        <img
          src="/waves-logo-small.png"
          alt="Waves"
          className="waves-shell-logo"
          style={{
            filter: isTransparent ? 'brightness(0) invert(1)' : 'none',
          }}
        />
        {locked ? null : <HeaderStoreLinks tone={tone} />}
        {/* Native app + signed in: a labeled way back to the account (the
            shell has no address bar). Renders nothing otherwise, and
            never when locked (it checks the context's `locked`). */}
        {locked ? null : <HeaderBackToAccount tone={tone} />}
        {/* marginLeft:auto keeps the phone CTA on the right even when
            HeaderStoreLinks renders null inside the native app (the
            logo is absolutely positioned, so space-between alone would
            pull the lone in-flow child to the left edge). */}
        {locked ? null : (
          <span className="waves-shell-right">
            <HelpPhoneLink tone={tone} />
          </span>
        )}
      </nav>
    </header>
  );
}

export default function WavesShell({
  children,
  variant = 'customer',
  topBar = 'solid',
  showFooter = true,
  footerTone,
  locked = false,
}) {
  const parentShell = React.useContext(WavesShellContext);
  const [footerNoGuarantee, setFooterNoGuarantee] = React.useState(false);
  if (parentShell?.inShell) return <>{children}</>;

  const isTransparent = topBar === 'transparent';
  const resolvedFooterTone = footerTone || (isTransparent ? 'light' : 'dark');

  return (
    <WavesShellContext.Provider value={{ variant, inShell: true, locked, setFooterNoGuarantee }}>
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--page)',
          color: 'var(--text)',
          fontFamily: "'Inter', system-ui, sans-serif",
        }}
      >
        {/* First focusable element: hidden-until-focus skip link past the
            header chrome (styles in index.css). */}
        <a href="#waves-shell-main" className="waves-skip-link">Skip to content</a>
        {isInAppReportViewer() ? null : <ShellTopBar isTransparent={isTransparent} locked={locked} />}
        {/* The ONE main landmark for every shell-wrapped page, in every
            state (loading/error included) — wrapped pages must not render
            their own <main>. Also the .waves-skip-link target. */}
        {/* tabIndex=-1: WebKit/Safari only moves focus to fragment targets
            that are programmatically focusable — without it the skip link
            scrolls but Tab keeps walking the header. */}
        <main id="waves-shell-main" tabIndex={-1} style={{
          flex: 1, display: 'flex', flexDirection: 'column', outline: 'none',
          // Native contentInset="never" leaves notch clearance to the shell.
          // Keep each page's own gutters inside that safe content area.
          paddingLeft: 'env(safe-area-inset-left, 0px)',
          paddingRight: 'env(safe-area-inset-right, 0px)',
          boxSizing: 'border-box',
        }}>
          {children}
        </main>
        {/* The ONE contentinfo landmark. Owning the footer here (not in each
            page column) keeps the rule full-width like the header's and
            stops short pages from sinking the legal lines under an empty
            band (chrome audit 2026-09-03). */}
        {showFooter && (
          <footer role="contentinfo" data-waves-shell-footer="" style={{
            paddingLeft: 'env(safe-area-inset-left, 0px)',
            paddingRight: 'env(safe-area-inset-right, 0px)',
            boxSizing: 'border-box',
          }}>
            {variant === 'customer' && !locked ? <BrandFooter /> : null}
            <TrustFooter tone={resolvedFooterTone} variant={variant} noGuarantee={footerNoGuarantee} plain={locked} />
          </footer>
        )}
      </div>
    </WavesShellContext.Provider>
  );
}
