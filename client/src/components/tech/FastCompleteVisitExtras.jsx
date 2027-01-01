// client/src/components/tech/FastCompleteVisitExtras.jsx
import React, { useCallback, useRef } from 'react';
import CloseoutExtras from './CloseoutExtras';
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

// The tip, the blog post and the wrap-up. `after`: under a finished report, where the review request comes first.
export function VisitExtras({ lines, wrapUp, tips, blog, form, setForm, tipBlog, request, service, clipEnabled, locked, onTipPending, after = false }) {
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
  if (after) return <><CloseoutExtras wrapUp={wrapUp} />{tipAndBlog}</>;
  return <CloseoutExtras wrapUp={wrapUp} optional={[tips, blog.available, form.blogPost]}>{tipAndBlog}</CloseoutExtras>;
}

// What a stop of several services asks once its report is written (owner 2027-01-01).
export function ReportExtras({ onDictationPending, locked, ...extras }) {
  const dictating = useDictationSources(onDictationPending);
  return (
    <fieldset className="tech-visit-form" disabled={locked}>
      <VisitExtras {...extras} locked={locked} onTipPending={dictating.tip} after />
      <VisitClipButton service={extras.service} request={extras.request} locked={locked} />
    </fieldset>
  );
}
