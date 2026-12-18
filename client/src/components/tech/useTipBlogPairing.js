import { useEffect, useRef, useState } from 'react';

export function applyTipPickWithBlog(prev, id, { blogPosts, blogAvailable, pairedPostId }) {
  const isPairedCurrent = Boolean(pairedPostId && prev.blogPost?.id === pairedPostId);
  if (prev.tipId === id) {
    return {
      form: { ...prev, tipId: '', customTip: '', blogPost: isPairedCurrent ? null : prev.blogPost },
      nextPairedPostId: isPairedCurrent ? null : pairedPostId,
    };
  }
  const linked = blogAvailable && blogPosts ? (blogPosts[id] || null) : null;
  const replaceBlog = Boolean(linked && (!prev.blogPost || isPairedCurrent));
  return {
    form: { ...prev, tipId: id, customTip: '', blogPost: replaceBlog ? linked : prev.blogPost },
    nextPairedPostId: replaceBlog ? (linked.id || linked.url || id) : pairedPostId,
  };
}

function findLocalBlogPostById(id, recentPosts, tipBlogPosts) {
  if (!id) return null;
  const fromRecent = Array.isArray(recentPosts) ? recentPosts.find((p) => p?.id === id) : null;
  if (fromRecent) return fromRecent;
  return Object.values(tipBlogPosts || {}).find((p) => p?.id === id) || null;
}

function useRestoredUndoBlogPost({ blog, tips, form, restoredBlogIdRef, manualTouchedRef, setForm, setPairedPostId }) {
  const { available, posts, lookup } = blog;
  const blogPosts = tips?.blogPosts;
  const needsHydration = !form.blogPost || (form.blogPost.id === restoredBlogIdRef.current && !form.blogPost.url);
  useEffect(() => {
    const restoredId = restoredBlogIdRef.current;
    if (!available || !restoredId || !needsHydration) return undefined;
    let cancelled = false;
    const apply = (post) => {
      if (cancelled || !post || restoredBlogIdRef.current !== restoredId) return;
      restoredBlogIdRef.current = null;
      setForm((prev) => (!prev.blogPost || prev.blogPost.id === restoredId ? { ...prev, blogPost: post } : prev));
    };
    const local = findLocalBlogPostById(restoredId, posts, blogPosts);
    if (local) { apply(local); return undefined; }
    if (typeof lookup === 'function') {
      Promise.resolve().then(() => lookup(restoredId))
        .then((data) => apply(Array.isArray(data?.posts) ? data.posts.find((p) => p?.id === restoredId) : null))
        .catch(() => {});
    }
    return () => { cancelled = true; };
  }, [available, posts, lookup, blogPosts, needsHydration, restoredBlogIdRef, setForm]);
  const initialBlogIdRef = useRef(restoredBlogIdRef.current);
  useEffect(() => {
    const savedId = initialBlogIdRef.current;
    if (!savedId || !tips || manualTouchedRef.current || form.blogPost?.id !== savedId) return;
    initialBlogIdRef.current = null;
    const paired = Boolean(form.tipId && blogPosts?.[form.tipId]?.id === savedId);
    if (paired) setPairedPostId(savedId);
    else manualTouchedRef.current = true;
  }, [tips, blogPosts, form.tipId, form.blogPost?.id, manualTouchedRef, setPairedPostId]);
}

export default function useTipBlogPairing({ service, form, tips, blog, setForm }) {
  const [pairedPostId, setPairedPostId] = useState(null);
  const restoredBlogIdRef = useRef(service?.restoredFromUndo?.blogPostId || null);
  const manualTouchedRef = useRef(Boolean(service?.restoredFromUndo && !restoredBlogIdRef.current));
  const blogPosts = tips?.blogPosts;
  useRestoredUndoBlogPost({ blog, tips, form, restoredBlogIdRef, manualTouchedRef, setForm, setPairedPostId });
  useEffect(() => {
    if (!blog.available || !form.tipId || form.blogPost || manualTouchedRef.current || restoredBlogIdRef.current) return;
    const linked = blogPosts?.[form.tipId] || null;
    if (!linked) return;
    setForm((prev) => (prev.tipId === form.tipId && !prev.blogPost ? { ...prev, blogPost: linked } : prev));
    setPairedPostId(linked.id || linked.url || form.tipId);
  }, [blog.available, form.tipId, form.blogPost, blogPosts, setForm]);
  const pickTip = (id) => {
    restoredBlogIdRef.current = null;
    const next = applyTipPickWithBlog(form, id, { blogPosts, blogAvailable: blog.available, pairedPostId });
    if (next.form.tipId && !next.form.blogPost) manualTouchedRef.current = false;
    setForm(next.form);
    setPairedPostId(next.nextPairedPostId);
  };
  const changeBlog = (post) => {
    restoredBlogIdRef.current = null;
    manualTouchedRef.current = true;
    setPairedPostId(null);
    setForm((prev) => ({ ...prev, blogPost: post }));
  };
  return { pairedPostId, isPaired: (post) => Boolean(pairedPostId && post?.id === pairedPostId), pickTip, changeBlog };
}
