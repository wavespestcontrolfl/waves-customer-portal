// Public archive page for a single sent newsletter. Linked from the
// /newsletter past-issues grid and the authenticated Learn tab in
// PortalPage (via /api/feed/newsletter, which sets
// link=/newsletter/archive/:id for every sent campaign).
//
// The campaign body is operator-authored HTML. We render it inside a
// sandboxed iframe (srcdoc) — no scripts, no plugins, popups allowed
// only so anchor clicks open in a new tab. allow-same-origin is set
// so we can read scrollHeight after load and size the iframe to fit
// the content.

import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import NewsletterSignup from '../components/NewsletterSignup';
import { COLORS as B, FONTS } from '../theme-brand';
import { WavesShell, CustomerColumn, PublicStateCard } from '../components/brand';
import { DOC_COLUMN_MAX } from '../theme-doc';
import { useGlassSurface } from '../glass/glass-engine';
import { usePageTitle } from '../hooks/useNoIndexMeta';
import PublicLoadError from '../components/PublicLoadError';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const PAGE_BG = '#FAF8F3';
const BORDER = '#E7E2D7';
const TEXT = '#04395E';
const BODY = '#3F4A65';

function ArchiveBody({ html }) {
  const iframeRef = useRef(null);
  const [height, setHeight] = useState(600);

  useEffect(() => {
    const el = iframeRef.current;
    if (!el) return;
    const measure = () => {
      try {
        const doc = el.contentDocument;
        if (!doc) return;
        // scrollHeight is the rendered height; add a small buffer to
        // avoid an internal scrollbar from sub-pixel rounding.
        const h = Math.max(doc.documentElement.scrollHeight, doc.body.scrollHeight);
        if (h && h !== height) setHeight(h + 16);
      } catch { /* sandbox blocked access — keep default */ }
    };
    el.addEventListener('load', measure);
    // Re-measure once images finish loading (they extend layout).
    const t = setTimeout(measure, 1500);
    return () => {
      el.removeEventListener('load', measure);
      clearTimeout(t);
    };
  }, [html]);

  // Wrap the operator HTML in a minimal document so font-family + max-width
  // apply consistently regardless of whether the body content has its own
  // styles. Email HTML rarely sets a viewport meta, which produces a
  // shrunken render on mobile — inject one.
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><base target="_blank"><style>
    html,body{margin:0;padding:0;background:#fff;color:${TEXT};}
    body{font-family:${FONTS.body};font-size:16px;line-height:1.6;padding:20px;}
    /* The system stack, not FONTS.serif (owner ruling C9, DECISIONS
       2026-09-11). This iframe is sandboxed, so glass-theme.css cannot reach
       inside it to enforce the sheet, and the serif it authored here was the
       only serif on any glass surface. */
    h1,h2,h3,h4{font-family:${FONTS.body};color:${TEXT};line-height:1.25;letter-spacing:0;}
    a{color:${B.wavesBlue};}
    img{max-width:100%;height:auto;}
    *{box-sizing:border-box;}
  </style></head><body>${html}</body></html>`;

  return (
    <iframe
      ref={iframeRef}
      title="Newsletter content"
      srcDoc={srcDoc}
      sandbox="allow-popups allow-popups-to-escape-sandbox allow-same-origin"
      style={{
        width: '100%',
        height,
        border: 'none',
        display: 'block',
        background: '#fff',
      }}
    />
  );
}

export default function NewsletterArchivePage() {
  const { id } = useParams();
  // Glass scene (owner 2026-07-09) — customers read the archive from inside
  // the portal (Learn tab + portal /newsletter landing), so it renders like
  // the other glass surfaces. The public/SEO archive lives on the astro site.
  useGlassSurface(true);
  return <NewsletterArchivePageInner key={id} id={id} />;
}

function NewsletterArchivePageInner({ id }) {
  const [post, setPost] = useState(null);
  const [status, setStatus] = useState('loading'); // loading | ok | notfound | error
  const [loadAttempt, setLoadAttempt] = useState(0);
  usePageTitle(post?.subject ? `${post.subject} | Waves Pest Control` : 'Waves Insider Newsletter | Waves Pest Control');

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    fetch(`${API_BASE}/public/newsletter/posts/${encodeURIComponent(id || '')}`)
      .then(async (r) => {
        if (cancelled) return;
        if (r.status === 404 || r.status === 410) { setStatus('notfound'); return; }
        if (!r.ok) { setStatus('error'); return; }
        const d = await r.json();
        if (cancelled) return;
        setPost(d);
        setStatus('ok');
      })
      .catch(() => { if (!cancelled) setStatus('error'); });
    return () => { cancelled = true; };
  }, [id, loadAttempt]);

  // Standard shell top bar — same header as /track (owner 2026-07-09):
  // store links · centered logo · help icons. The navy issue strip stays
  // as a sub-header beneath it.
  if (status === 'loading') {
    return (
      <WavesShell variant="customer" topBar="solid">
        <CustomerColumn data-glass-clear="" style={{ background: PAGE_BG }}>
          <div role="status" aria-live="polite" style={{ padding: '48px 20px', textAlign: 'center', color: BODY, fontSize: 16 }}>
            Loading newsletter issue…
          </div>
        </CustomerColumn>
      </WavesShell>
    );
  }
  if (status === 'error') {
    return (
      <WavesShell variant="customer" topBar="solid">
        {/* The shared column, same as the not-found branch below: the 48/20
            wrapper gave this state a 20px gutter while its sibling had 16. */}
        <CustomerColumn data-glass-clear="" style={{ background: PAGE_BG }}>
          <PublicLoadError resource="newsletter issue" onRetry={() => setLoadAttempt(a => a + 1)} />
        </CustomerColumn>
      </WavesShell>
    );
  }
  if (status === 'notfound') {
    return (
      <WavesShell variant="customer" topBar="solid">
        <CustomerColumn data-glass-clear="" style={{ background: PAGE_BG }}>
          {/* contact="none": this page's terminal action has never been a phone
              number — it points back at the newsletter index. */}
          <PublicStateCard state="not-found" title="We couldn't find that issue." contact="none">
            <p style={{ margin: '0 0 24px' }}>It may have been removed or the link is incorrect.</p>
            <a
              href="https://www.wavespestcontrol.com/newsletter/"
              data-glass-accent=""
              data-glass-size="primary"
              style={{
                fontFamily: FONTS.ui,
                fontSize: 16,
                fontWeight: 700,
                letterSpacing: 0,
                color: '#fff',
                background: B.glassNavy,
                border: `1px solid ${B.glassNavy}`,
                borderRadius: 8,
                minHeight: 48,
                padding: '12px 22px',
                textDecoration: 'none',
                display: 'inline-block',
              }}
            >
              See the latest issues
            </a>
          </PublicStateCard>
        </CustomerColumn>
      </WavesShell>
    );
  }

  const dateLabel = post?.sentAt
    ? new Date(post.sentAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
    : '';

  return (
    <WavesShell variant="customer" topBar="solid">
    <div data-glass-clear="" style={{ background: PAGE_BG, flex: 1 }}>
      {/* Header strip */}
      <div style={{ background: B.glassNavy, color: '#fff', padding: '16px 24px' }}>
        <div style={{ maxWidth: DOC_COLUMN_MAX, margin: '0 auto', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
          {/* Portal /newsletter landing retired 2026-07-09 — the astro site
              is the single newsletter landing. */}
          <a
            href="https://www.wavespestcontrol.com/newsletter/"
            style={{
              fontFamily: FONTS.ui,
              fontSize: 14,
              fontWeight: 700,
              letterSpacing: 0,
              textTransform: 'uppercase',
              color: '#fff',
              textDecoration: 'none',
            }}
          >← Waves Newsletter</a>
          {dateLabel && (
            <span style={{ fontFamily: FONTS.body, fontSize: 14, color: 'rgba(255,255,255,0.78)' }}>
              {dateLabel}
            </span>
          )}
        </div>
      </div>

      {/* One CustomerColumn owns the width/gutter/top/bottom recipe for all
          three content sections below (audit G-01) — the header strip above
          is chrome and keeps its own inline maxWidth. Relative gaps between
          the three sections (16 / 36) are the same values the page always
          used; only the shared outer recipe moved into the primitive. */}
      <CustomerColumn>
        {/* Subject + preview */}
        <div>
          <h1 style={{
            fontFamily: FONTS.serif,
            fontSize: 34,
            fontWeight: 500,
            color: TEXT,
            letterSpacing: 0,
            lineHeight: 1.15,
            margin: '0 0 8px',
          }}>
            {post.subject}
          </h1>
          {post.previewText && (
            <p style={{
              fontFamily: FONTS.body,
              fontSize: 16,
              color: BODY,
              lineHeight: 1.55,
              margin: 0,
            }}>{post.previewText}</p>
          )}
        </div>

        {/* Body — sandboxed render of the email HTML */}
        <div style={{ marginTop: 16 }}>
          <div data-glass="card" style={{
            background: '#fff',
            border: `1px solid ${BORDER}`,
            borderRadius: 8,
            overflow: 'hidden',
          }}>
            <ArchiveBody html={post.htmlBody} />
          </div>
        </div>

        {/* Inline signup CTA */}
        <div style={{ marginTop: 36 }}>
          <div data-glass="card" style={{
            background: '#fff',
            border: `1px solid ${BORDER}`,
            borderRadius: 8,
            padding: '24px 20px',
            textAlign: 'center',
          }}>
            <NewsletterSignup
              variant="light"
              source="newsletter_archive"
              heading="Want the next one in your inbox?"
              blurb="Free, no spam, unsubscribe anytime."
            />
          </div>
        </div>
      </CustomerColumn>

    </div>
    </WavesShell>
  );
}
