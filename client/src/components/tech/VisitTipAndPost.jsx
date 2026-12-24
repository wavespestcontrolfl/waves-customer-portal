// client/src/components/tech/VisitTipAndPost.jsx
// The tip and the Waves blog post on the termite, trapping, mosquito and tree and shrub sheets, both picked for the
// service when the sheet opens (owner 2026-12-24).
import React from 'react';
import { TipSection, techTipsOf, useTipLibrary } from './FastCompleteParts';
import { BlogPostSection, useBlogPostOffer } from './FastCompleteReport';
import useTipBlogPairing from './useTipBlogPairing';

/** `optional`: what CloseoutExtras counts. `fields()`: the /complete fields. The sheet's form starts with `blogPost: null`. */
export function useTipAndPost({ service, request, form, setForm }) {
  const base = `/admin/dispatch/${service?.id}`;
  const tips = useTipLibrary({ base, request });
  const blog = useBlogPostOffer({ base, request });
  const pairing = useTipBlogPairing({ service, form, tips, blog, setForm });
  return {
    form, setForm, tips, blog, pairing,
    optional: [!!tips, blog.available],
    fields: () => ({ techTips: techTipsOf(form, !!tips), ...(form.blogPost ? { blogPostId: form.blogPost.id } : {}) }),
  };
}

export default function VisitTipAndPost({ offer, serviceId, locked, onDictationPending }) {
  const { form, setForm, tips, blog, pairing } = offer;
  return (
    <>
      {tips && (
        <TipSection
          quiet library={tips} tipId={form.tipId} customTip={form.customTip} locked={locked}
          onPick={pairing.pickTip}
          onCustom={(value) => setForm((prev) => ({ ...prev, customTip: value, tipId: value.trim() ? '' : prev.tipId }))}
          mic={{ serviceId, onPendingChange: onDictationPending }}
        />
      )}
      {blog.available && (
        <BlogPostSection
          quiet serviceId={serviceId} search={blog.search} value={form.blogPost} pairedFromTip={pairing.isPaired(form.blogPost)}
          locked={locked} onChange={pairing.changeBlog}
        />
      )}
    </>
  );
}
