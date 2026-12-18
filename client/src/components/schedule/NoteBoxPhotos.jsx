// Photos in the notes box (GATE_NOTE_BOX_PHOTOS, owner "ok go" 2026-10-02 on
// the Fast Complete mockup v8, call 10): the visit's photos sit inside the
// notes box, each with a short description the tech types or says. A
// description is the photo's caption: it goes to the report writer with the
// notes and prints under the photo on the customer's report. The AI photo
// read ("Describe with AI") and its summary live here too, so the separate
// photo section goes away. The tech's Fast Complete sheet uses it too
// (FastCompleteReport.jsx TechNoteBoxPhotos), for photos already staged on
// the visit: those carry an id and a URL instead of data, may have no limit,
// and save a description on the server (onCaption answers a promise; the
// editor closes once it resolves true and stays open with the words
// otherwise).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Camera, Mic, MicOff } from 'lucide-react';
import useModalFocus from '../../hooks/useModalFocus';
import useSpeechDictation from '../../hooks/useSpeechDictation';

export const PHOTO_CAPTION_MAX_CHARS = 200;

// A photo's identity: a staged photo's id, else the office form's data URL.
const photoKey = (photo) => (photo ? (photo.id ?? photo.data ?? null) : null);

function PhotoLightbox({ photo, index, onClose }) {
  const dialogRef = useModalFocus(Boolean(photo), onClose);
  if (!photo || typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Photo ${index + 1} preview`}
      onClick={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}
      style={{
        position: 'fixed', inset: 0, zIndex: 1200, background: 'rgba(17, 19, 21, 0.92)',
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12,
        padding: 'calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))',
      }}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label="Close photo preview"
        style={{
          position: 'absolute',
          top: 'calc(14px + env(safe-area-inset-top, 0px))',
          right: 'calc(14px + env(safe-area-inset-right, 0px))',
          minWidth: 44, minHeight: 44, borderRadius: 999,
          border: '1px solid rgba(255,255,255,0.3)', background: '#181b1f', color: '#f4f5f6', fontSize: 20, cursor: 'pointer',
        }}
      >
        ×
      </button>
      <img
        src={photo.data || photo.url}
        alt={photo.caption || photo.name || `Photo ${index + 1}`}
        style={{ maxWidth: '100%', maxHeight: '78vh', objectFit: 'contain', borderRadius: 8 }}
      />
      {photo.caption && (
        <p style={{ margin: 0, maxWidth: 640, color: '#f4f5f6', fontSize: 15, textAlign: 'center', lineHeight: 1.45 }}>
          {photo.caption}
        </p>
      )}
    </div>,
    document.body,
  );
}

function useInlineDirtyKeys(photos) {
  const [dirtyMap, setDirtyMap] = useState({});
  const setDirty = useCallback((key, isDirty) => {
    setDirtyMap((prev) => {
      if (Boolean(prev[key]) === isDirty) return prev;
      const next = { ...prev };
      if (isDirty) next[key] = true;
      else delete next[key];
      return next;
    });
  }, []);
  const liveKeys = new Set((photos || []).map((p, idx) => String(photoKey(p) ?? idx)));
  return { hasDirty: Object.keys(dirtyMap).some((k) => liveKeys.has(k)), setDirty };
}

function InlinePhotoCard({ photo, index, disabled, palette, button, captionPresets, onZoom, onCaption, onRemove, onDirtyChange }) {
  const saved = photo.caption || '';
  const [draft, setDraft] = useState(saved);
  const [focused, setFocused] = useState(false);
  const dirtyRef = useRef(false);
  useEffect(() => {
    if (!dirtyRef.current) setDraft(saved);
  }, [saved]);
  const commit = async (nextRaw) => {
    const clean = String(nextRaw ?? draft).trim().slice(0, PHOTO_CAPTION_MAX_CHARS);
    if (clean === saved.trim()) {
      dirtyRef.current = false;
      onDirtyChange?.(false);
      return;
    }
    const ok = await onCaption?.(index, clean);
    if (ok !== false) {
      dirtyRef.current = false;
      onDirtyChange?.(false);
    }
  };
  return (
    <div style={{ position: 'relative', width: 'calc(50% - 5px)', minWidth: 140, display: 'grid', gap: 6 }}>
      <button
        type="button"
        onClick={onZoom}
        aria-label={`Zoom photo ${index + 1}`}
        style={{ display: 'block', padding: 0, border: 'none', background: 'none', cursor: 'zoom-in', width: '100%' }}
      >
        <img
          src={photo.data || photo.url}
          alt={saved || photo.name || `Photo ${index + 1}`}
          style={{ width: '100%', aspectRatio: '4 / 3', objectFit: 'cover', borderRadius: 8, border: `1px solid ${palette.border}`, display: 'block' }}
        />
      </button>
      <div onFocus={() => setFocused(true)} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }} style={{ display: 'grid', gap: 6 }}>
        <textarea
          rows={2} value={draft} disabled={disabled} maxLength={PHOTO_CAPTION_MAX_CHARS}
          aria-label={`Description for photo ${index + 1}`} placeholder="Describe what this photo shows…"
          onChange={(e) => { dirtyRef.current = true; onDirtyChange?.(true); setDraft(e.target.value); }}
          onBlur={() => { void commit(draft); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.currentTarget.blur(); } }}
          style={{ width: '100%', boxSizing: 'border-box', background: palette.card, color: palette.text, border: `1px solid ${palette.border}`, borderRadius: 6, padding: '8px 10px', fontSize: 14, lineHeight: 1.35, resize: 'vertical' }}
        />
        {focused && Array.isArray(captionPresets) && captionPresets.length > 0 && (
          <CaptionPresetChips presets={captionPresets} draft={draft} disabled={disabled} button={button} palette={palette} onPick={(preset) => { dirtyRef.current = true; onDirtyChange?.(true); setDraft(preset); void commit(preset); }} />
        )}
      </div>
      <button
        type="button" onClick={onRemove} disabled={disabled} aria-label={`Remove photo ${index + 1}`}
        style={{ position: 'absolute', top: -6, right: -6, width: 24, height: 24, borderRadius: '50%', background: palette.text, color: palette.card, border: 'none', fontSize: 14, lineHeight: 1, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
      >
        ×
      </button>
    </div>
  );
}

function PhotoListGrid({ photos, inlineCaptions, disabled, savingKeys, palette, button, captionPresets, onOpen, onZoom, onCaption, onRemove, onInlineDirty }) {
  if (!photos.length) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
      {photos.map((photo, index) => {
        const key = String(photoKey(photo) ?? index);
        const cardDisabled = disabled || Boolean(savingKeys && savingKeys[key]);
        return inlineCaptions ? (
          <InlinePhotoCard
            key={photo.id ?? (photo.data ? `${index}-${photo.name}` : index)}
            photo={photo} index={index} disabled={cardDisabled} palette={palette} button={button}
            captionPresets={captionPresets} onZoom={() => onZoom(index)} onCaption={onCaption} onRemove={() => onRemove(index)}
            onDirtyChange={(dirty) => onInlineDirty?.(key, dirty)}
          />
        ) : (
          <PhotoThumb
            key={photo.id ?? (photo.data ? `${index}-${photo.name}` : index)}
            photo={photo} index={index} disabled={cardDisabled} palette={palette}
            onOpen={() => onOpen(index)} onRemove={() => onRemove(index)}
          />
        );
      })}
    </div>
  );
}

function photoActionHint(count, editing, inlineCaptions, nudgeText) {
  if (editing) return null;
  if (count === 0) return nudgeText ? { testId: 'photo-nudge-hint', text: nudgeText } : null;
  return { testId: null, text: inlineCaptions ? 'Tap photo to zoom · type caption below' : 'Tap a photo to describe it' };
}

export default function NoteBoxPhotos({
  photos, max, disabled, savingKeys,
  palette,
  dictationServiceId,
  addLockedWhileEditing = false,
  inlineCaptions,
  onAdd,
  onRemove,
  onCaption,
  onEditingChange,
  micBusy = false,
  onDescribeWithAi,
  describing,
  describeError,
  summary,
  summaryLabel,
  onSummary,
  onAddSummaryToNotes,
  nudgeText = null,
  captionPresets = [],
}) {
  // The open description: which photo, and a session count that remounts
  // its editor (and the editor's own mic) for every photo opened.
  const [editing, setEditing] = useState(null);
  const [editingKey, setEditingKey] = useState(null);
  const [session, setSession] = useState(0);
  const [zoomIndex, setZoomIndex] = useState(null);
  const inlineDirty = useInlineDirtyKeys(photos);
  const open = (index) => {
    if (disabled) return;
    setEditing(index);
    setEditingKey(photoKey(photos[index]));
    setSession((n) => n + 1);
  };
  const close = () => setEditing(null);
  // A restored or discarded draft can replace the photos under an open
  // description: it closes rather than save onto, or wait on, a photo it was
  // not opened for (codex local r3 on #5589).
  const isOpen = editing != null && photos[editing] != null && photoKey(photos[editing]) === editingKey;
  useEffect(() => {
    if (editing != null && !isOpen) setEditing(null);
  }, [editing, isOpen]);
  const editingPhoto = isOpen ? photos[editing] : null;
  // The form holds Generate and Complete while a description is open: it may
  // carry typed or dictated words not yet on the photo.
  useEffect(() => {
    onEditingChange?.(isOpen || inlineDirty.hasDirty);
  }, [isOpen, inlineDirty.hasDirty, onEditingChange]);
  useEffect(() => () => onEditingChange?.(false), [onEditingChange]);
  const button = {
    background: 'transparent',
    color: palette.text,
    border: `1px solid ${palette.border}`,
    borderRadius: 999,
    padding: '8px 14px',
    fontSize: 14,
    cursor: disabled ? 'not-allowed' : 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    opacity: disabled ? 0.5 : 1,
  };

  return (
    <div style={{ display: 'grid', gap: 10, padding: '10px 12px 12px', borderTop: `1px solid ${palette.border}` }}>
      <PhotoListGrid
        photos={photos} inlineCaptions={inlineCaptions} disabled={disabled} savingKeys={savingKeys} palette={palette} button={button}
        captionPresets={captionPresets} onOpen={open} onZoom={setZoomIndex} onCaption={onCaption}
        onRemove={(index) => { close(); setZoomIndex(null); onRemove(index); }}
        onInlineDirty={inlineDirty.setDirty}
      />
      <PhotoLightbox photo={photos[zoomIndex]} index={zoomIndex} onClose={() => setZoomIndex(null)} />

      {editingPhoto && (
        <CaptionEditor
          key={session}
          index={editing}
          initial={editingPhoto.caption || ''}
          disabled={disabled}
          micBusy={micBusy}
          palette={palette}
          button={button}
          dictationServiceId={dictationServiceId}
          captionPresets={captionPresets}
          onSave={(caption) => {
            const saved = onCaption(editing, caption);
            if (saved && typeof saved.then === 'function') {
              return saved.then((ok) => { if (ok) close(); return ok; });
            }
            close();
            return null;
          }}
          onCancel={close}
        />
      )}

      <PhotoActions
        count={photos.length}
        max={max}
        disabled={disabled}
        editing={editing != null}
        inlineCaptions={inlineCaptions}
        addLocked={addLockedWhileEditing && editing != null}
        button={button}
        palette={palette}
        onAdd={onAdd}
        onDescribeWithAi={onDescribeWithAi}
        describing={describing}
        nudgeText={nudgeText}
      />
      {describeError && <div style={{ fontSize: 14, color: palette.danger }}>{describeError}</div>}

      {summary !== '' && onSummary && (
        <PhotoSummary
          summary={summary}
          label={summaryLabel}
          disabled={disabled}
          palette={palette}
          button={button}
          onSummary={onSummary}
          onAddToNotes={onAddSummaryToNotes}
        />
      )}
    </div>
  );
}

function CaptionPresetChips({ presets, draft, disabled, button, palette, onPick }) {
  if (!Array.isArray(presets) || !presets.length) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }} role="group" aria-label="Quick photo descriptions">
      {presets.map((preset) => {
        const active = draft.trim() === preset;
        return (
          <button
            key={preset}
            type="button"
            data-testid="photo-caption-preset"
            disabled={disabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(preset)}
            style={{
              ...button,
              padding: '6px 12px',
              fontSize: 14,
              background: active ? palette.text : palette.card,
              color: active ? palette.card : palette.text,
              borderColor: active ? palette.text : palette.border,
            }}
          >
            {preset}
          </button>
        );
      })}
    </div>
  );
}

// One photo's description, with its own mic: the editor mounts for that
// photo and unmounts when it closes or another photo opens, so the
// dictation hook's own unmount ends the session. A recording stops without
// uploading, a microphone still asking for permission is released, and a
// transcript in flight never reaches another photo.
// While the form is busy (a report being written from these captions) the
// editor locks: nothing changes a caption the report request already read.
// `micBusy`: the notes mic is recording or transcribing, and one microphone
// records at a time (an upload recording would hear both).
function CaptionEditor({ index, initial, disabled, micBusy, palette, button, dictationServiceId, captionPresets, onSave, onCancel }) {
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const dictation = useSpeechDictation(
    (text) => setDraft((prev) => (prev ? `${prev} ${text}` : text).slice(0, PHOTO_CAPTION_MAX_CHARS)),
    { uploadServiceId: dictationServiceId },
  );
  // A dictation still opening, recording or transcribing has words on the
  // way: Save waits for them, so a caption never closes on what was said.
  const locked = disabled || saving;
  const hearing = dictation.starting || dictation.listening || dictation.uploading;
  const saveOff = locked || hearing;
  const saveLabel = saving ? 'Saving…' : dictation.uploading ? 'Transcribing…' : 'Save description';
  const save = () => {
    if (saveOff || savingRef.current) return;
    const pending = onSave(draft.trim());
    if (pending && typeof pending.then === 'function') {
      savingRef.current = true;
      setSaving(true);
      pending.finally(() => {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      });
    }
  };
  // Escape cancels the description, never the form around it
  // (useModalFocus leaves an owned Escape to its owner).
  return (
    <div
      style={{ display: 'grid', gap: 8 }}
      data-modal-escape-owned="true"
      onKeyDown={(e) => {
        if (e.key === 'Escape') { e.preventDefault(); if (!saving) onCancel(); }
      }}
    >
      <label style={{ display: 'grid', gap: 4, fontSize: 14, color: palette.text }}>
        {`Description for photo ${index + 1}`}
        <span style={{ position: 'relative', display: 'block' }}>
          <input
            value={draft}
            disabled={locked}
            maxLength={PHOTO_CAPTION_MAX_CHARS}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); save(); }
            }}
            placeholder={dictation.listening ? 'Listening… say what the photo shows' : 'What the photo shows, in a few words'}
            autoFocus
            style={{
              width: '100%',
              boxSizing: 'border-box',
              background: palette.card,
              color: palette.text,
              border: `1px solid ${palette.border}`,
              borderRadius: 8,
              padding: '10px 12px',
              paddingRight: dictation.supported ? 48 : 12,
              fontSize: 14,
            }}
          />
          {dictation.supported && (
            <button
              type="button"
              onClick={dictation.toggle}
              disabled={locked || dictation.uploading || (micBusy && !dictation.listening)}
              aria-label={dictation.listening ? 'Stop describing by voice' : 'Describe by voice'}
              style={{
                position: 'absolute',
                top: '50%',
                right: 6,
                transform: 'translateY(-50%)',
                width: 36,
                height: 36,
                borderRadius: '50%',
                border: `1px solid ${dictation.listening ? palette.danger : palette.border}`,
                background: dictation.listening ? palette.danger : palette.card,
                color: dictation.listening ? palette.onDanger : palette.text,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              {dictation.listening ? <MicOff size={15} strokeWidth={2.2} /> : <Mic size={15} strokeWidth={2.2} />}
            </button>
          )}
        </span>
      </label>
      <CaptionPresetChips presets={captionPresets} draft={draft} disabled={locked} button={button} palette={palette} onPick={setDraft} />
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" onClick={save} disabled={saveOff} style={{ ...button, opacity: saveOff ? 0.5 : 1, background: palette.text, color: palette.card, borderColor: palette.text }}>
          {saveLabel}
        </button>
        <button type="button" onClick={onCancel} disabled={saving} style={{ ...button, opacity: saving ? 0.5 : 1 }}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// One photo in the notes box: tap it to describe it; × removes it.
function PhotoThumb({ photo, index, disabled, palette, onOpen, onRemove }) {
  const caption = photo.caption || '';
  return (
    <div style={{ position: 'relative', width: 112 }}>
      <button
        type="button"
        onClick={onOpen}
        disabled={disabled}
        aria-label={`Describe photo ${index + 1}`}
        style={{ display: 'block', padding: 0, border: 'none', background: 'none', cursor: disabled ? 'default' : 'pointer', width: '100%', textAlign: 'left' }}
      >
        <img
          src={photo.data || photo.url}
          alt={caption || photo.name || `Photo ${index + 1}`}
          style={{ width: 112, aspectRatio: '4 / 3', objectFit: 'cover', borderRadius: 8, border: `1px solid ${palette.border}`, display: 'block' }}
        />
        <span
          style={{
            display: 'block',
            marginTop: 4,
            fontSize: 14,
            lineHeight: 1.3,
            color: caption ? palette.text : palette.muted,
            overflowWrap: 'anywhere',
          }}
        >
          {caption || 'Add a description'}
        </span>
      </button>
      <button
        type="button"
        onClick={onRemove}
        disabled={disabled}
        aria-label={`Remove photo ${index + 1}`}
        style={{
          position: 'absolute',
          top: -6,
          right: -6,
          width: 22,
          height: 22,
          borderRadius: '50%',
          background: palette.text,
          color: palette.card,
          border: 'none',
          fontSize: 14,
          lineHeight: 1,
          cursor: 'pointer',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        ×
      </button>
    </div>
  );
}

// The AI photo read's summary, reviewed in place ("Add to technician
// notes" on an untyped visit; a typed visit's summary goes on the report).
function PhotoSummary({ summary, label, disabled, palette, button, onSummary, onAddToNotes }) {
  const empty = !summary.trim();
  return (
    <div style={{ display: 'grid', gap: 6 }}>
      <div style={{ fontSize: 14, fontWeight: 500, color: palette.text }}>{label}</div>
      <textarea
        value={summary}
        onChange={(e) => onSummary(e.target.value)}
        rows={3}
        maxLength={600}
        style={{
          width: '100%',
          boxSizing: 'border-box',
          background: palette.card,
          color: palette.text,
          border: `1px solid ${palette.border}`,
          borderRadius: 8,
          padding: 10,
          fontSize: 14,
          resize: 'vertical',
        }}
      />
      {onAddToNotes && (
        <div>
          <button
            type="button"
            onClick={onAddToNotes}
            disabled={disabled || empty}
            style={{ ...button, opacity: disabled || empty ? 0.5 : 1 }}
          >
            Add to technician notes
          </button>
        </div>
      )}
    </div>
  );
}

// The notes box's photo actions: Add photo (up to the visit's limit),
// "Describe with AI" once there are photos, and the tap-to-describe hint.
function PhotoActions({ count, max, disabled, editing, inlineCaptions, addLocked, button, palette, onAdd, onDescribeWithAi, describing, nudgeText = null }) {
  const limited = Number.isFinite(max);
  const addOff = disabled || addLocked || (limited && count >= max);
  const describeOff = disabled || describing;
  const hint = photoActionHint(count, editing, inlineCaptions, nudgeText);
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
      <button type="button" onClick={onAdd} disabled={addOff} style={{ ...button, opacity: addOff ? 0.5 : 1 }}>
        <Camera size={15} strokeWidth={2.2} aria-hidden="true" />
        {count && limited ? `Add photo (${count}/${max})` : 'Add photo'}
      </button>
      {count > 0 && onDescribeWithAi && (
        <button
          type="button"
          onClick={onDescribeWithAi}
          disabled={describeOff}
          style={{ ...button, opacity: describeOff ? 0.5 : 1, cursor: describing ? 'wait' : button.cursor }}
        >
          {describing ? 'Describing…' : 'Describe with AI'}
        </button>
      )}
      {hint && (
        <span data-testid={hint.testId || undefined} style={{ fontSize: 14, lineHeight: 1.4, color: palette.muted }}>
          {hint.text}
        </span>
      )}
    </div>
  );
}
