import React, { useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { useNoIndexMeta, usePageTitle } from "../hooks/useNoIndexMeta";
import { FileText, Sprout } from "lucide-react";
import DocumentActionBar from "../components/DocumentActionBar";
import {
  OutlineSectionsList,
  SnapshotAside,
  findToday,
  programFor,
} from "../components/portal/OutlineSectionsView";
import { useGlassSurface } from "../glass/glass-engine";
import { PublicStateCard } from "../components/brand";
import { WAVES_SUPPORT_PHONE_DISPLAY } from "../constants/business";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function LoadingState() {
  return (
    <div data-glass-clear="" className="flex-1 bg-waves-page px-4 py-10">
      <div data-glass="soft" className="mx-auto max-w-3xl rounded-md border border-zinc-200 bg-white p-6 text-slate-600">
        Loading your program overview...
      </div>
    </div>
  );
}

// Every terminal state keeps a forward action (audit S2-2): the phone number
// is rendered as visible digits (desktop readers can't tap tel: links), and
// transient failures get a Try again. `gone` (404/410) skips the retry — a
// dead token can't recover, so the copy points at a resend instead.
function ErrorState({ kind, message, onRetry }) {
  const gone = kind === "gone";
  return (
    <div data-glass-clear="" className="flex-1 bg-waves-page px-4 py-10">
      <div className="mx-auto max-w-3xl">
        <PublicStateCard
          state={gone ? "expired" : "error"}
          title={gone ? "This outline link has expired" : "We couldn't load your program overview"}
          onRetry={gone ? undefined : onRetry}
          contact="call"
        >
          {message}
        </PublicStateCard>
      </div>
    </div>
  );
}

export default function ServiceOutlinePage() {
  const { token } = useParams();
  useGlassSurface(true);
  useNoIndexMeta("noindex,nofollow,noarchive");
  const prevTokenRef = useRef(token);
  const [packet, setPacket] = useState(null);
  const [loading, setLoading] = useState(true);
  // { kind: 'gone' | 'transient', message } — never a raw HTTP status.
  const [error, setError] = useState(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    if (prevTokenRef.current !== token) {
      prevTokenRef.current = token;
      setPacket(null);
    }

    setLoading(true);
    setError(null);
    fetch(`${API_BASE}/service-outlines/${encodeURIComponent(token)}`)
      .then(async (response) => {
        if (!response.ok) {
          // 404/410 = dead token (the server 410s expired links); anything
          // else is treated as transient. A non-JSON error body (proxy 5xx)
          // must never surface as "HTTP 500" — that read as a dead end.
          const gone = response.status === 404 || response.status === 410;
          const err = new Error(gone ? "gone" : "transient");
          err.kind = gone ? "gone" : "transient";
          throw err;
        }
        return response.json();
      })
      .then((data) => {
        if (!cancelled) setPacket(data.packet);
      })
      .catch((err) => {
        if (cancelled) return;
        const kind = err.kind === "gone" ? "gone" : "transient";
        setError({
          kind,
          message: kind === "gone"
            ? `This link may have expired or isn't valid. Call us at ${WAVES_SUPPORT_PHONE_DISPLAY} and we'll resend it — or check your texts for a newer link.`
            : "This is usually a brief connection hiccup. Try again in a moment, or give us a call and we'll walk you through your program.",
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, retryNonce]);

  const program = programFor(packet?.content);
  usePageTitle(program.pageTitle);

  if (loading) return <LoadingState />;
  if (error) {
    return (
      <ErrorState
        kind={error.kind}
        message={error.message}
        onRetry={() => setRetryNonce((n) => n + 1)}
      />
    );
  }

  const content = packet?.content || {};
  const today = findToday(content.sections);
  const estimatePath = content.cta?.estimatePath;
  const trackCtaClick = (target) => {
    const url = `${API_BASE}/service-outlines/${encodeURIComponent(token)}/cta-click`;
    const payload = JSON.stringify({ cta: "view_estimate", target });
    if (navigator.sendBeacon) {
      const blob = new Blob([payload], { type: "application/json" });
      navigator.sendBeacon(url, blob);
      return;
    }
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      keepalive: true,
    }).catch(() => {});
  };

  return (
    <div data-glass-clear="" className="flex-1 bg-waves-page text-waves-blue-deeper">
      {/* Wordmark row removed — the WavesShell top bar (App.jsx route wrap,
          owner 2026-07-06) provides the brand chrome; this strip keeps only
          the View Estimate CTA. */}
      {estimatePath && (
        <header data-glass-clear="" className="border-b border-zinc-200 bg-white">
          <div className="mx-auto flex max-w-[760px] items-center justify-end gap-4 px-4 py-3">
            <a
              href={estimatePath}
              onClick={() => trackCtaClick(estimatePath)}
              data-glass-accent=""
              data-glass-size="primary"
              className="inline-flex h-12 items-center justify-center rounded-[10px] bg-waves-blue-deeper px-4 text-sm font-semibold text-white hover:bg-waves-blue-dark"
            >
              View Estimate
            </a>
          </div>
        </header>
      )}

      {/* div, not <main> — WavesShell supplies the main landmark. */}
      <div>
        <div className="mx-auto max-w-[760px] px-4 pt-6">
          {/* No server-side outline PDF render — Share + Print only. */}
          <DocumentActionBar shareTitle="Waves program outline" style={{ marginBottom: 0 }} />
        </div>
        <section data-glass-clear="" className="bg-white mt-6">
          <div className="mx-auto grid max-w-[760px] gap-8 px-4 py-10 lg:grid-cols-[1fr_320px]">
            <div>
              <div className="inline-flex items-center gap-2 rounded-xs border border-waves-success-border bg-waves-success-bg px-3 py-1 text-sm font-semibold uppercase tracking-wide text-waves-success">
                <Sprout size={14} strokeWidth={1.75} />
                {program.badge}
              </div>
              <h1 className="mt-4 max-w-3xl text-4xl font-semibold tracking-tight text-waves-blue-deeper">{content.title}</h1>
              <p className="mt-4 max-w-3xl text-lg leading-8 text-slate-600">{content.intro}</p>
            </div>
            <SnapshotAside content={content} today={today} />
          </div>
        </section>

        <section className="mx-auto max-w-[760px] px-4 py-8">
          <OutlineSectionsList sections={content.sections || []} today={today} />
        </section>

        {Array.isArray(content.productCards) && content.productCards.length > 0 && (
          <section className="mx-auto max-w-[760px] px-4 pb-8">
            <div data-glass="card" className="rounded-md border border-zinc-200 bg-white p-5">
              <h2 className="text-xl font-semibold text-waves-blue-deeper">Approved Product Details</h2>
              <p className="mt-2 text-base leading-6 text-slate-600">These products may be relevant when turf type, site conditions, label directions, weather, and local rules allow.</p>
              <div className="mt-4 grid gap-4 md:grid-cols-2">
                {content.productCards.map((product) => (
                  <article key={product.id} className="rounded-md border border-zinc-200 p-4">
                    <h3 className="font-semibold text-waves-blue-deeper">{product.name}</h3>
                    <p className="mt-1 text-sm uppercase tracking-wide text-zinc-500">{product.category}</p>
                    <p className="mt-3 text-base leading-6 text-slate-600">{product.summary}</p>
                    {product.epaRegistrationNumber && <p className="mt-3 text-sm text-zinc-500">EPA Reg. No. {product.epaRegistrationNumber}</p>}
                  </article>
                ))}
              </div>
            </div>
          </section>
        )}

        <section className="mx-auto max-w-[760px] px-4 pb-12">
          <div data-glass-ink="light" className="flex flex-col items-start justify-between gap-4 rounded-md bg-waves-blue-deeper p-5 text-white md:flex-row md:items-center">
            <div>
              <h2 className="text-xl font-semibold">Ready to review the estimate?</h2>
              <p className="mt-1 text-base text-zinc-300">The outline explains the program. The estimate shows pricing and approval steps.</p>
            </div>
            {estimatePath && (
              <a
                href={estimatePath}
                onClick={() => trackCtaClick(estimatePath)}
                data-glass-accent=""
                data-glass-size="primary"
                className="inline-flex h-12 items-center justify-center rounded-[10px] bg-white px-5 text-sm font-semibold text-waves-blue-deeper hover:bg-surface-hover"
              >
                <FileText size={16} strokeWidth={1.75} className="mr-2" />
                View Estimate
              </a>
            )}
          </div>
        </section>

      </div>
    </div>
  );
}
