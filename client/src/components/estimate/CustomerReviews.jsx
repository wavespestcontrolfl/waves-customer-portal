/**
 * Customer reviews carousel — React port of the server-rendered estimate's
 * "Customer reviews" card. Pulls the same rotating Google-review pool
 * (/api/reviews/featured, shared with wavespestcontrol.com), shows pages of
 * three with dot navigation and a 6s auto-advance, and falls back to GBP
 * profile cards when no reviews are available so the section never renders
 * broken or empty.
 */
import { useEffect, useRef, useState } from 'react';
import { estimateCard, estimateInnerBox } from './cardStyles';
import { glassCopyActive, GLASS_COPY } from '../../lib/estimate-glass-copy';
import { fiveStarReviews, GlassReviewMarquee, GlassSectionCta } from './glass/GlassEstimateExtras';
import { GbpProfilesRow } from './GoogleProfilesCard';
import { W } from './tokens';


const API_BASE = import.meta.env.VITE_API_URL || '/api';
// 3 reviews per page on desktop, 2 on phones (owner directive) — the
// dots pager scrolls the rest.
const MOBILE_MAX_WIDTH = 640;
function pageSizeForViewport() {
  if (typeof window === 'undefined') return 3;
  return window.innerWidth <= MOBILE_MAX_WIDTH ? 2 : 3;
}
const ROTATE_MS = 6000;

// All four GBP profiles (owner directive 2026-07-10) — same list the
// server-rendered page falls back to. No `location` on these cards: the
// profile name already names the location, so "Waves Venice · Venice" read
// double (owner directive 2026-07-23).
const REVIEW_FALLBACKS = [
  { name: 'Lakewood Ranch', placeId: 'ChIJVbBOKGYyTCgRVFz8_lu61Mw' },
  { name: 'Parrish', placeId: 'ChIJM32aQRIlw4gRr7goqhbAVpw' },
  { name: 'Sarasota', placeId: 'ChIJeT_63_Y5w4gRGTNLozgSmdw' },
  { name: 'Venice', placeId: 'ChIJ81vmrblZw4gRREDmlDUpq0E' },
].map((l) => ({
  reviewerName: `Waves ${l.name}`,
  text: `Read current Google reviews for our ${l.name} location.`,
  url: `https://www.google.com/maps/place/?q=place_id:${l.placeId}`,
  fallback: true,
}));

// A commercial proposal shows only the reviews that fit a business (owner 2026-10-26, choice 2A): of the 181 Google
// reviews none comes from a commercial customer, and the ones about a home, family, pets or a yard read wrong on a
// business proposal. Visual selection only: the reviews themselves are shown word for word.
const HOME_LIFE_RE = /\b(home|homes|house|pool|lanai|yard|lawn|kids|children|family|dog|dogs|cat|cats|pets?|garage|attic|bedroom|kitchen|neighbou?rs?|grass|shrubs?|garden|patio|driveway)\b/i;
export function businessFitReviews(list) {
  return (Array.isArray(list) ? list : []).filter((review) => !HOME_LIFE_RE.test(String(review?.text || '')));
}

function Stars({ rating }) {
  const filled = Math.max(1, Math.min(5, Math.round(Number(rating || 5))));
  return (
    <div role="img" aria-label={`Rated ${filled} out of 5 stars`} style={{ color: W.yellow, fontSize: 14, letterSpacing: 1, marginBottom: 8 }}>
      {'★'.repeat(filled)}{'☆'.repeat(5 - filled)}
    </div>
  );
}

function ReviewCard({ review }) {
  return (
    <div style={estimateInnerBox({ padding: 16, display: 'flex', flexDirection: 'column', minHeight: 150 })}>
      {/* Fallback cards are profile LINKS, not reviews — a fabricated
          five-star row (and its "Rated 5 out of 5 stars" aria-label) on
          them misrepresents an unrated card (estimator audit 2026-07-24). */}
      {review.fallback ? null : <Stars rating={review.starRating} />}
      <p style={{
        fontSize: 14, margin: '0 0 12px', lineHeight: 1.5, color: W.textBody,
        fontStyle: review.fallback ? 'normal' : 'italic', flex: 1,
      }}>
        {review.fallback ? review.text : `“${review.text}”`}
      </p>
      <div style={{ fontSize: 14, color: W.textCaption }}>
        <strong style={{ color: W.blueDeeper }}>{review.reviewerName || 'Waves customer'}</strong>
        {review.location ? ` · ${review.location}` : ''}
      </div>
      {review.url ? (
        <a href={review.url} target="_blank" rel="noopener noreferrer" style={{
          fontSize: 14, fontWeight: 600, color: W.blueDeeper, marginTop: 8,
        }}>
          {review.fallback ? 'Open Google reviews' : 'View local reviews'}
        </a>
      ) : null}
    </div>
  );
}

function reviewsWords(commercial) {
  if (commercial) return ['What our customers say', 'Real Google reviews from Waves customers across our service area.'];
  if (glassCopyActive()) return [GLASS_COPY.reviewsTitle, GLASS_COPY.reviewsExcerpt];
  return ['Customer reviews', 'Real Google reviews from homeowners across our service area.'];
}

function ReviewsHeading({ commercial }) {
  const [title, lead] = reviewsWords(commercial);
  return (
    <>
      <div style={{
        fontSize: 14, fontWeight: 700, color: W.textCaption,
        textTransform: 'uppercase', letterSpacing: '0.12em', marginBottom: 8,
      }}>
        Reviews
      </div>
      <h2 style={{ fontSize: 24, fontWeight: 500, lineHeight: 1.2, color: W.blueDeeper, margin: '0 0 8px' }}>{title}</h2>
      <p className="gc-lead" style={{ fontSize: 14, color: W.textCaption, margin: '0 0 16px', lineHeight: 1.5 }}>{lead}</p>
    </>
  );
}

export default function CustomerReviews({ onJoinNeighbors = null, commercial = false }) {
  const [reviews, setReviews] = useState(null);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(pageSizeForViewport);
  const timerRef = useRef(null);

  useEffect(() => {
    const onResize = () => {
      const next = pageSizeForViewport();
      setPageSize((prev) => {
        if (prev !== next) setPage(0);
        return next;
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    let cancelled = false;
    // A commercial proposal reads a wider page of the pool, then keeps the first 8 that fit a business.
    fetch(`${API_BASE}/reviews/featured?limit=${commercial ? 40 : 8}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('reviews fetch failed'))))
      .then((body) => {
        if (cancelled) return;
        const usable = (body?.reviews || []).filter((x) => x?.text && x.text.length > 40);
        const list = commercial ? businessFitReviews(usable).slice(0, 8) : usable;
        setReviews(list.length ? list : REVIEW_FALLBACKS);
      })
      .catch(() => { if (!cancelled) setReviews(REVIEW_FALLBACKS); });
    return () => { cancelled = true; };
  }, [commercial]);

  const pageCount = reviews ? Math.max(1, Math.ceil(reviews.length / pageSize)) : 1;

  useEffect(() => {
    if (!reviews || pageCount <= 1) return undefined;
    timerRef.current = setInterval(() => setPage((p) => (p + 1) % pageCount), ROTATE_MS);
    return () => clearInterval(timerRef.current);
  }, [reviews, pageCount]);

  const showPage = (next) => {
    setPage(((next % pageCount) + pageCount) % pageCount);
    // Manual navigation restarts the auto-advance clock so the page the
    // customer just picked doesn't rotate away moments later.
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = setInterval(() => setPage((p) => (p + 1) % pageCount), ROTATE_MS);
    }
  };

  if (!reviews) return null;

  // Glass (PR C): real 5-star reviews render as the continuous GBP-native
  // marquee; the paged carousel stays for the non-glass control, for the
  // GBP profile fallbacks (a marquee of fallback links reads as fake
  // reviews), and when fewer than three TRUE 5-star reviews exist — the
  // gate uses the same filter the marquee applies, so it can never render
  // an empty section.
  const marqueeReviews = fiveStarReviews(reviews);
  const glassMarquee = glassCopyActive() && marqueeReviews.length >= 3
    ? <GlassReviewMarquee reviews={marqueeReviews} />
    : null;

  const start = page * pageSize;
  const visibleCount = Math.min(pageSize, reviews.length);
  const visible = Array.from({ length: visibleCount }, (_, offset) => reviews[(start + offset) % reviews.length]);

  return (
    <section {...(commercial ? { 'data-glass': 'card', 'data-testid': 'commercial-reviews' } : {})} style={estimateCard()}>
      <ReviewsHeading commercial={commercial} />
      {glassMarquee || (
        <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))' }}>
          {visible.map((review, i) => (
            <ReviewCard key={`${review.reviewerName || 'review'}-${start + i}`} review={review} />
          ))}
        </div>
      )}
      {/* CTA sits BELOW the reviews, centered (owner 2026-07-06) — read the
          proof first, then the ask. */}
      {glassCopyActive() && onJoinNeighbors ? (
        <GlassSectionCta label="Join your neighbors →" onClick={onJoinNeighbors} style={{ margin: '16px 0 0', justifyContent: 'center' }} />
      ) : null}
      {/* GBP profile tiles live INSIDE this section (owner 2026-08-08) — the
          standalone "Find us on Google" card stacked under this one read as a
          duplicate review section. Suppressed in fallback mode: the fallback
          review cards ARE the GBP profile links, so the row would repeat them. */}
      {reviews.some((r) => r.fallback) ? null : (
        <div style={{ marginTop: 20, paddingTop: 16, borderTop: `1px solid ${W.warmBorder}` }}>
          <p style={{ fontSize: 14, color: W.textCaption, margin: '0 0 12px', lineHeight: 1.5 }}>
            Read them yourself — four offices, every one of them 5 stars on Google:
          </p>
          <GbpProfilesRow />
        </div>
      )}
      {pageCount > 1 && !glassMarquee ? (
        <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 16 }}>
          {Array.from({ length: pageCount }, (_, i) => (
            <button
              key={i}
              type="button"
              aria-label={`Review group ${i + 1}`}
              onClick={() => showPage(i)}
              style={{
                // 32px hit area around a 9px dot (touch-target audit 2026-07-06).
                width: 32, height: 32, borderRadius: '50%', border: 0, padding: 0,
                cursor: 'pointer', background: 'transparent',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
            >
              <span aria-hidden="true" style={{
                width: 9, height: 9, borderRadius: '50%', display: 'block',
                background: i === page ? W.blueDeeper : W.warmBorder,
              }} />
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
