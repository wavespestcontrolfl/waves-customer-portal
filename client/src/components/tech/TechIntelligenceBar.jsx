/**
 * Tech Intelligence Bar
 * client/src/components/tech/TechIntelligenceBar.jsx
 *
 * Mobile-first field assistant for technicians.
 * Read-only tools, short responses, one-tap quick actions.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { getAdminAuthToken, getAdminDisplayName } from '../../lib/adminAuth';
import { filesToImageParts, MAX_ATTACHMENTS } from '../../utils/ibImages';
import { useAutoGrowTextarea } from '../../hooks/useAutoGrowTextarea';
import useAskDraftHold from '../../hooks/useAskDraftHold';
import { renderAnswerInline } from '../admin/answerInline';
import DictationButton from './DictationButton';
import TechInstantAnswers from './TechInstantAnswers';
import TechSnapId from './TechSnapId';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
// Waves Admin look (DECISIONS 2026-10-03): ink and stone surfaces; `teal` is the ink accent.
const D = { bg: '#fafaf9', card: '#ffffff', border: '#d6d3d1', teal: '#1c1917', green: '#1c1917', amber: '#854d0e', text: '#1c1917', muted: '#57534e', white: '#fff' };
const MIC_PALETTE = { accent: D.teal, muted: D.muted, red: '#dc2626', card: D.bg };
const FONT = "'Roboto', system-ui, sans-serif";
// Owner-reported bug (#5218 was the admin fix, this is the owner-approved
// tech-bar follow-up): the composer was a single-line <input>, so dictated
// or long typed text couldn't be seen or edited past the cut-off. Tech
// portal is mostly phones, so both composers use the same mobile-friendly
// cap the admin mobile sheet uses — roughly 6 lines, then scroll internally.
const TECH_COMPOSER_MAX_HEIGHT = () => Math.min(148, window.innerHeight * 0.4);

function mergeDictatedPrompt(prev, text) {
  const clean = String(text || '').trim();
  if (!clean) return prev;
  if (!prev || !prev.trim()) return clean;
  return /\s$/.test(prev) ? `${prev}${clean}` : `${prev} ${clean}`;
}

function techFetch(path, options = {}) {
  const token = getAdminAuthToken();
  return fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...options,
  }).then(async r => {
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      throw new Error(body.message || body.error || `HTTP ${r.status}`);
    }
    return r.json();
  });
}

// Bold and links in answer text (components/admin/answerInline).
const ANSWER_INLINE = { strong: { style: { color: D.text, fontWeight: 500 } } };

function renderMarkdown(text) {
  if (!text) return null;
  return text.split('\n').map((line, i) => {
    if (!line.trim()) return <div key={i} style={{ height: 6 }} />;
    if (line.startsWith('### ') || line.startsWith('## ')) return <div key={i} style={{ fontSize: 14, fontWeight: 500, color: D.text, marginTop: 10, marginBottom: 4 }}>{line.replace(/^#+\s/, '')}</div>;
    if (line.match(/^[-•*]\s/)) return <div key={i} style={{ display: 'flex', gap: 6, paddingLeft: 2, marginBottom: 2 }}><span style={{ color: D.teal, fontSize: 8, marginTop: 6 }}>●</span><span>{renderAnswerInline(line.replace(/^[-•*]\s/, ''), ANSWER_INLINE)}</span></div>;
    return <div key={i} style={{ marginBottom: 3 }}>{renderAnswerInline(line, ANSWER_INLINE)}</div>;
  });
}


function TechSendAction({ loading, attachmentsLoading, hasPrompt, dictationPending, onSubmit }) {
  if (loading || attachmentsLoading) {
    return (
      <div style={{ padding: '6px 10px', borderRadius: 4, background: `${D.teal}22`, color: D.teal, fontSize: 14, fontWeight: 500, animation: 'pulse 1.5s ease infinite' }}>...</div>
    );
  }
  if (!hasPrompt) return null;
  const cursor = dictationPending ? 'not-allowed' : 'pointer';
  const opacity = dictationPending ? 0.4 : 1;
  return (
    <button type="button" onClick={onSubmit} disabled={dictationPending} style={{
      padding: '6px 12px', borderRadius: 4, background: D.teal, color: D.white,
      border: 'none', fontSize: 14, fontWeight: 500, cursor, opacity,
    }}>Go</button>
  );
}

function TechComposerRow({
  inputRef, prompt, onPromptChange, onKeyDown, onFocus, loading, attachmentsLoading,
  dictationPending, hasResponse, fileInputRef, onFilesChange, onDictate, onPendingChange,
  resendWanted, onSubmit, onClear,
}) {
  const attachCursor = attachmentsLoading ? 'not-allowed' : 'pointer';
  const attachOpacity = attachmentsLoading ? 0.45 : 1;
  return (
    <div data-own-mic="" style={{ padding: '10px 12px', display: 'flex', alignItems: 'flex-end', gap: 8 }}>
      <div style={{
        width: 28, height: 28, borderRadius: 4,
        background: D.teal, color: D.white,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 14, flexShrink: 0,
      }}>⚡</div>
      <textarea
        ref={inputRef}
        rows={1}
        id="tech-intelligence-prompt"
        name="tech-intelligence-prompt"
        aria-label="Ask Waves AI"
        value={prompt}
        onChange={e => onPromptChange(e.target.value)}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        placeholder="Ask anything..."
        enterKeyHint="send"
        style={{
          flex: 1, minWidth: 0, padding: '8px 10px', background: D.bg, border: `1px solid ${D.border}`,
          borderRadius: 4, color: D.text, fontSize: 14, fontFamily: FONT,
          outline: 'none', boxSizing: 'border-box', resize: 'none',
        }}
      />
      {!loading && (
        <>
          <button type="button" onClick={() => fileInputRef.current?.click()} title="Attach a photo" aria-label="Attach a photo" style={{
            width: 32, height: 32, borderRadius: 4, background: 'transparent',
            border: `1px solid ${D.border}`, color: D.muted, cursor: attachCursor,
            opacity: attachOpacity,
            display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, padding: 0,
          }} disabled={attachmentsLoading}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <path d="M21 15l-5-5L5 21" />
            </svg>
          </button>
          <DictationButton
            onAppend={onDictate}
            onPendingChange={onPendingChange}
            resendWanted={resendWanted}
            disabled={loading || attachmentsLoading}
            size={32}
            title="Dictate question"
            palette={MIC_PALETTE}
          />
        </>
      )}
      <input ref={fileInputRef} type="file" accept="image/*" multiple style={{ display: 'none' }}
        onChange={(e) => { onFilesChange(e.target.files); e.target.value = ''; }} />
      <TechSendAction
        loading={loading}
        attachmentsLoading={attachmentsLoading}
        hasPrompt={Boolean(prompt.trim())}
        dictationPending={dictationPending}
        onSubmit={onSubmit}
      />
      {hasResponse && (
        <button type="button" onClick={onClear} style={{
          padding: '6px 8px', background: 'transparent', border: `1px solid ${D.border}`,
          borderRadius: 4, color: D.muted, fontSize: 14, fontWeight: 500, cursor: 'pointer',
        }}>✕</button>
      )}
    </div>
  );
}

function TechAttachmentStrip({ attachments, onRemove }) {
  if (!attachments.length) return null;
  return (
    <div style={{ padding: '0 12px 10px', display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {attachments.map((a, i) => (
        <div key={i} style={{ position: 'relative', width: 48, height: 48, borderRadius: 4, overflow: 'hidden', border: `1px solid ${D.border}` }}>
          <img src={a.previewUrl} alt={a.name} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          <button type="button" onClick={() => onRemove(i)} title="Remove" aria-label={`Remove ${a.name}`} style={{
            position: 'absolute', top: 2, right: 2, width: 16, height: 16, borderRadius: '50%',
            border: 'none', background: 'rgba(28,25,23,0.85)', color: D.white, fontSize: 14, lineHeight: 1,
            cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0,
          }}>×</button>
        </div>
      ))}
    </div>
  );
}

function TechFollowUpRow({
  followUpRef, prompt, onPromptChange, onKeyDown, loading, attachmentsLoading,
  dictationPending, onDictate, onPendingChange, resendWanted, onSubmit,
}) {
  const canSend = Boolean(prompt.trim()) && !attachmentsLoading && !dictationPending;
  return (
    <div data-own-mic="" style={{ marginTop: 10, display: 'flex', gap: 6, alignItems: 'flex-end' }}>
      <textarea
        ref={followUpRef}
        rows={1}
        aria-label="Follow-up question"
        value={prompt}
        onChange={e => onPromptChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Follow up..."
        enterKeyHint="send"
        style={{ flex: 1, minWidth: 0, padding: '7px 10px', background: D.bg, border: `1px solid ${D.border}`, borderRadius: 4, color: D.text, fontSize: 14, fontFamily: FONT, outline: 'none', boxSizing: 'border-box', resize: 'none' }}
      />
      <DictationButton
        onAppend={onDictate}
        onPendingChange={onPendingChange}
        resendWanted={resendWanted}
        disabled={loading || attachmentsLoading}
        size={32}
        title="Dictate follow-up"
        palette={MIC_PALETTE}
      />
      <button type="button" onClick={onSubmit} disabled={!canSend} style={{
        padding: '7px 12px', background: D.teal, color: D.white, border: 'none', borderRadius: 4, fontSize: 14, fontWeight: 500,
        cursor: canSend ? 'pointer' : 'not-allowed', opacity: canSend ? 1 : 0.4,
      }}>Go</button>
    </div>
  );
}

export default function TechIntelligenceBar() {
  const [prompt, setPrompt] = useState('');
  const [loading, setLoading] = useState(false);
  const [response, setResponse] = useState(null);
  const [conversationHistory, setConversationHistory] = useState([]);
  const [quickActions, setQuickActions] = useState([]);
  const [expanded, setExpanded] = useState(false);
  const [attachments, setAttachments] = useState([]);
  const [attachmentsLoading, setAttachmentsLoading] = useState(false);
  const [dictationPending, setDictationPending] = useState(false);
  useAskDraftHold(prompt, attachments.length, attachmentsLoading);
  const fileInputRef = useRef(null);
  const attachmentConversionRef = useRef(0);
  const attachmentsLoadingRef = useRef(false);
  const submittingRef = useRef(false);
  const epochRef = useRef(0);
  const pendingMicsRef = useRef({ main: false, followUp: false });
  const mountedRef = useRef(true);
  const inputRef = useRef(null);
  const followUpRef = useRef(null);

  useEffect(() => () => { epochRef.current += 1; }, []);

  const techName = getAdminDisplayName('Tech');

  useAutoGrowTextarea(inputRef, prompt, TECH_COMPOSER_MAX_HEIGHT);
  useAutoGrowTextarea(followUpRef, prompt, TECH_COMPOSER_MAX_HEIGHT);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const isMounted = useCallback(() => mountedRef.current, []);

  const updateDictationPending = useCallback((slot, pending) => {
    pendingMicsRef.current[slot] = Boolean(pending);
    setDictationPending(pendingMicsRef.current.main || pendingMicsRef.current.followUp);
  }, []);

  const onMainPendingChange = useCallback((pending) => updateDictationPending('main', pending), [updateDictationPending]);
  const onFollowUpPendingChange = useCallback((pending) => updateDictationPending('followUp', pending), [updateDictationPending]);

  const appendDictated = useCallback((text) => {
    if (!String(text || '').trim()) return;
    setPrompt(prev => mergeDictatedPrompt(prev, text));
    setExpanded(true);
  }, []);

  const setAttachmentBusy = useCallback((busy) => {
    attachmentsLoadingRef.current = busy;
    setAttachmentsLoading(busy);
  }, []);

  const resetAttachments = useCallback(() => {
    attachmentConversionRef.current += 1;
    setAttachments([]);
    setAttachmentBusy(false);
  }, [setAttachmentBusy]);

  const addAttachments = useCallback(async (files) => {
    const conversionId = attachmentConversionRef.current + 1;
    attachmentConversionRef.current = conversionId;
    setAttachmentBusy(true);
    try {
      const { parts } = await filesToImageParts(files, attachments.length);
      if (attachmentConversionRef.current === conversionId && parts.length) {
        setAttachments(prev => [...prev, ...parts].slice(0, MAX_ATTACHMENTS));
      }
    } finally {
      if (attachmentConversionRef.current === conversionId) {
        setAttachmentBusy(false);
      }
    }
  }, [attachments.length, setAttachmentBusy]);

  const removeAttachment = useCallback((index) => {
    setAttachments(prev => prev.filter((_, i) => i !== index));
  }, []);

  useEffect(() => {
    techFetch('/admin/intelligence-bar/quick-actions?context=tech')
      .then(d => setQuickActions(d.actions || []))
      .catch(() => {
        setQuickActions([
          { id: 'route', label: "Today's Route", prompt: "What's my route today?", icon: '📅' },
          { id: 'next', label: "What's Next?", prompt: "What's my next stop?", icon: '➡️' },
          { id: 'weather', label: 'Spray Check', prompt: 'Can I spray right now?', icon: '🌤️' },
          { id: 'protocol', label: 'Protocol', prompt: 'Quarterly pest control protocol', icon: '📖' },
        ]);
      });
  }, []);

  const submit = useCallback(async (text) => {
    const q = (text ?? prompt).trim();
    const micBusy = pendingMicsRef.current.main || pendingMicsRef.current.followUp;
    if (!q || loading || submittingRef.current || attachmentsLoadingRef.current || micBusy) return;
    submittingRef.current = true;
    const epoch = ++epochRef.current;
    setLoading(true); setExpanded(true); setResponse(null);

    let answered = false;
    try {
      const data = await techFetch('/admin/intelligence-bar/query', {
        method: 'POST',
        body: JSON.stringify({
          prompt: q, conversationHistory,
          context: 'tech',
          pageData: { tech_name: techName },
          ...(attachments.length
            ? { images: attachments.map(({ mediaType, data: d }) => ({ mediaType, data: d })) }
            : {}),
        }),
      });
      answered = true;
      if (epoch !== epochRef.current) return;
      setResponse(data.response);
      setConversationHistory(data.conversationHistory || []);
    } catch (err) {
      if (epoch !== epochRef.current) return;
      setResponse(`Error: ${err.message}`);
    } finally {
      if (epoch === epochRef.current) {
        submittingRef.current = false;
        setLoading(false);
        if (answered) {
          setPrompt('');
          resetAttachments();
        }
      }
    }
  }, [prompt, loading, conversationHistory, techName, attachments, resetAttachments]);

  const handleKeyDown = (e) => {
    // isComposing / keyCode 229 is the Enter that confirms an IME
    // (Japanese/Chinese/Korean, etc.) candidate — it must never submit.
    const composing = e.nativeEvent?.isComposing || e.keyCode === 229;
    if (e.key === 'Enter' && !e.shiftKey && !composing) {
      e.preventDefault();
      submit();
    }
    // Shift+Enter falls through unhandled — the textarea's own default
    // behavior inserts a newline.
  };

  const clear = () => {
    epochRef.current += 1;
    submittingRef.current = false;
    setLoading(false);
    setConversationHistory([]);
    setResponse(null);
    setExpanded(false);
    resetAttachments();
  };

  const showQuickActions = expanded && !response && !loading;
  const showResponse = Boolean(response) && !loading;
  const isErrorResponse = typeof response === 'string' && response.startsWith('Error:');

  return (
    <div style={{
      background: D.card, border: `0.5px solid ${D.border}`, borderRadius: 6,
      marginBottom: 16, overflow: 'hidden',
    }}>
      {/* Input */}
      <TechComposerRow
        inputRef={inputRef}
        prompt={prompt}
        onPromptChange={setPrompt}
        onKeyDown={handleKeyDown}
        onFocus={() => setExpanded(true)}
        loading={loading}
        attachmentsLoading={attachmentsLoading}
        dictationPending={dictationPending}
        hasResponse={Boolean(response) || loading}
        fileInputRef={fileInputRef}
        onFilesChange={addAttachments}
        onDictate={appendDictated}
        onPendingChange={onMainPendingChange}
        resendWanted={isMounted}
        onSubmit={() => submit()}
        onClear={clear}
      />

      {/* Attached photos */}
      <TechAttachmentStrip attachments={attachments} onRemove={removeAttachment} />

      {/* Quick Actions — 2-column grid for mobile */}
      {showQuickActions && (
        <div style={{ padding: '0 12px 10px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
          {quickActions.map(a => (
            <button key={a.id} type="button" disabled={dictationPending} onClick={() => {
              if (pendingMicsRef.current.main || pendingMicsRef.current.followUp) return;
              setPrompt(a.prompt);
              submit(a.prompt);
            }} style={{
              display: 'flex', alignItems: 'center', gap: 6, padding: '10px 10px',
              background: D.bg, border: `1px solid ${D.border}`, borderRadius: 4,
              color: D.muted, fontSize: 14, fontWeight: 500, cursor: dictationPending ? 'not-allowed' : 'pointer',
              opacity: dictationPending ? 0.5 : 1,
              fontFamily: FONT, textAlign: 'left',
            }}>
              <span style={{ fontSize: 15 }}>{a.icon}</span>
              <span>{a.label}</span>
            </button>
          ))}
        </div>
      )}

      {/* Instant answers — deterministic chips, never the AI query route */}
      <TechInstantAnswers techFetch={techFetch} expanded={expanded} response={response} loading={loading} />

      {/* Vision Snap-to-ID — gated 1-tap photo identifier (pest / weed / label / gate code) */}
      <TechSnapId techFetch={techFetch} />

      {/* Loading */}
      {loading && (
        <div style={{ padding: '6px 12px 12px' }} role="status" aria-live="polite" aria-label="Thinking">
          {[85, 60].map((w, i) => (
            <div key={i} style={{ height: 10, borderRadius: 4, marginBottom: 4, background: `linear-gradient(90deg, ${D.border}44, ${D.border}88, ${D.border}44)`, backgroundSize: '200% 100%', animation: 'shimmer 1.5s ease infinite', width: `${w}%` }} />
          ))}
        </div>
      )}

      {/* Response */}
      {showResponse && (
        <div style={{ padding: '0 12px 12px', maxHeight: 350, overflowY: 'auto' }} aria-live="polite">
          <div role={isErrorResponse ? 'alert' : undefined} style={{ fontSize: 14, lineHeight: 1.6, color: D.text, fontFamily: FONT }}>
            {renderMarkdown(response)}
          </div>
          {/* Follow-up */}
          <TechFollowUpRow
            followUpRef={followUpRef}
            prompt={prompt}
            onPromptChange={setPrompt}
            onKeyDown={handleKeyDown}
            loading={loading}
            attachmentsLoading={attachmentsLoading}
            dictationPending={dictationPending}
            onDictate={appendDictated}
            onPendingChange={onFollowUpPendingChange}
            resendWanted={isMounted}
            onSubmit={() => submit()}
          />
        </div>
      )}

      <style>{`
        @keyframes shimmer { 0% { background-position: 200% 0; } 100% { background-position: -200% 0; } }
        @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
      `}</style>
    </div>
  );
}
