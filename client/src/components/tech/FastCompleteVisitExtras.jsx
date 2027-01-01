// client/src/components/tech/FastCompleteVisitExtras.jsx
import React, { useCallback, useRef } from 'react';
import CloseoutExtras from './CloseoutExtras';
import { StaysOpen } from './FastCompleteBothVisits';
import { TipSection, useDictationSources } from './FastCompleteParts';
import { BlogPostSection } from './FastCompleteReport';
import { TipAndBlogLines } from './TalkVisitLines';
import { useNoteClip } from './FastCompleteVoiceFill';
import { VisitClipButton } from './VisitCapture';

function VisitTipAndBlogSection({ lines = false, tips, blog, form, setCustomTip, tipBlog, locked, mic }) {
  // `onPicked` closes the line once something is picked; taking the pick off leaves the list open.
  const tip = tips && ((onPicked) => (
    <TipSection
      library={tips}
      tipId={form.tipId}
      customTip={form.customTip}
      locked={locked}
      quiet
      onPick={(id) => { tipBlog.pickTip(id); if (id !== form.tipId) onPicked?.(); }}
      onCustom={setCustomTip}
      mic={mic}
    />
  ));
  const post = (blog.available || form.blogPost) && ((onPicked) => (
    <BlogPostSection
      quiet
      serviceId={mic?.serviceId}
      search={blog.search}
      value={form.blogPost}
      locked={locked}
      onChange={(next) => { tipBlog.changeBlog(next); if (next) onPicked?.(); }}
    />
  ));
  if (lines) return <TipAndBlogLines library={tips} form={form} locked={locked} tip={tip} blog={post} />;
  return <>{tip && tip()}{post && post()}</>;
}

// The tip, the blog post and the wrap-up. At a stop of several services they wait for the report, where the review request comes first
// (`after`).
export function VisitExtras({ lines, wrapUp, tips, blog, form, setForm, tipBlog, request, service, clipEnabled, locked, onTipPending, several, after = false }) {
  const setCustomTip = useCallback((value) => setForm((prev) => ({ ...prev, customTip: value, tipId: value.trim() ? '' : prev.tipId })), [setForm]);
  // The tip's own line is heard by the same transcriber as the note.
  const ownTipRef = useRef(form.customTip);
  ownTipRef.current = form.customTip;
  const appendOwnTip = useCallback((text) => setCustomTip(ownTipRef.current.trim() ? `${ownTipRef.current.trimEnd()} ${text}` : text), [setCustomTip]);
  const tipClip = useNoteClip({ enabled: clipEnabled, request, serviceId: service?.id, onText: appendOwnTip });
  const tipAndBlog = (
    <VisitTipAndBlogSection lines={lines}
      tips={tips} blog={blog} form={form} setCustomTip={setCustomTip} tipBlog={tipBlog} locked={locked}
      mic={{ serviceId: service?.id, onPendingChange: onTipPending, onClip: tipClip.onClip, error: tipClip.error }}
    />
  );
  if (several && !after) return null;
  if (after) return <><CloseoutExtras wrapUp={wrapUp} />{tipAndBlog}</>;
  return <CloseoutExtras wrapUp={wrapUp} optional={[tips, blog.available, form.blogPost]}>{tipAndBlog}</CloseoutExtras>;
}

/**
 * Under the report: what a stop of several services asks once it is `written`, and the visits that stay open. At a stop of one the
 * visit screen has the Wrap-up, so it shows here only when the send check found something in it to change.
 */
export function ReportExtras({ onDictationPending, written, stop, locked, ...extras }) {
  const dictating = useDictationSources(onDictationPending);
  const { several, wrapUp, service, request } = extras;
  return (
    <>
      {several && written && (
        <fieldset className="tech-visit-form" disabled={locked}>
          <VisitExtras {...extras} locked={locked} onTipPending={dictating.tip} after />
          <VisitClipButton service={service} request={request} locked={locked} />
        </fieldset>
      )}
      {written && <StaysOpen stop={stop} locked={locked} />}
      {!several && wrapUp.view.notice && <fieldset className="tech-visit-form" disabled={locked}><CloseoutExtras wrapUp={wrapUp} /></fieldset>}
    </>
  );
}
