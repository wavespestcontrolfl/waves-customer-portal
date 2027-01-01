import React from 'react';
import {
  STATION_FRAME_H,
  STATION_FRAME_W,
  STATION_MAX_ZOOM,
  STATION_ZOOM_STEP,
  pinRingRadius,
} from './stationPinGeometry';
import { StationPin } from './StationPin';

export const STATION_NUDGE_BUTTONS = [
  { label: '←', name: 'Nudge pin left', dx: -1, dy: 0 },
  { label: '↑', name: 'Nudge pin up', dx: 0, dy: -1 },
  { label: '↓', name: 'Nudge pin down', dx: 0, dy: 1 },
  { label: '→', name: 'Nudge pin right', dx: 1, dy: 0 },
];

export const STATION_ARROW_DELTAS = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

// `station.at` is where its picture is drawn (layoutPins); while it is dragged the picture keeps
// that distance from the crosshair, which marks the exact spot.
export function StationPinGlyph({ program, station, status, fill, viewScale, isSelected, dragPreview, accent, disabled }) {
  const isDragging = dragPreview?.key === station.key;
  const cx = (isDragging ? dragPreview.cx : station.shape.cx) * STATION_FRAME_W;
  const cy = (isDragging ? dragPreview.cy : station.shape.cy) * STATION_FRAME_H;
  const picture = {
    x: station.at.x + cx - station.shape.cx * STATION_FRAME_W,
    y: station.at.y + cy - station.shape.cy * STATION_FRAME_H,
  };
  const ringColor = isDragging && dragPreview.blocked ? '#ef4444' : accent;
  return (
    <g style={{ cursor: disabled ? 'default' : isDragging ? 'grabbing' : 'grab' }}>
      {isDragging && dragPreview.origin && (
        <circle
          cx={dragPreview.origin.cx * STATION_FRAME_W}
          cy={dragPreview.origin.cy * STATION_FRAME_H}
          r={12 * viewScale}
          fill="none"
          stroke="rgba(255,255,255,0.85)"
          strokeWidth={2 * viewScale}
          strokeDasharray={`${4 * viewScale} ${3 * viewScale}`}
        />
      )}
      {(isSelected || isDragging) && (
        <circle
          cx={picture.x}
          cy={picture.y}
          r={(pinRingRadius(program) + (isDragging ? 3 : 0)) * viewScale}
          fill="none"
          stroke={ringColor}
          strokeWidth={3 * viewScale}
        />
      )}
      <g opacity={isDragging ? 0.92 : 1}>
        <StationPin program={program} number={station.number} at={picture} status={status} color={fill} scale={viewScale} />
      </g>
      {isDragging && (
        <g stroke={ringColor} strokeWidth={1.6 * viewScale} opacity={0.95} pointerEvents="none">
          <line x1={cx - 26 * viewScale} y1={cy} x2={cx - 14 * viewScale} y2={cy} />
          <line x1={cx + 14 * viewScale} y1={cy} x2={cx + 26 * viewScale} y2={cy} />
          <line x1={cx} y1={cy - 26 * viewScale} x2={cx} y2={cy - 14 * viewScale} />
          <line x1={cx} y1={cy + 14 * viewScale} x2={cx} y2={cy + 26 * viewScale} />
        </g>
      )}
    </g>
  );
}

export function StationZoomStack({ zoomLevel, canPan, disabled, onZoom, onReset }) {
  const btnStyle = (blocked, height = 40, fontSize = 22) => ({
    width: 40,
    height,
    borderRadius: 8,
    border: 'none',
    background: 'rgba(15,25,35,0.72)',
    color: '#fff',
    fontSize,
    lineHeight: 1,
    fontWeight: 500,
    cursor: disabled || blocked ? 'default' : 'pointer',
    opacity: disabled || blocked ? 0.35 : 1,
    touchAction: 'manipulation',
  });
  const items = [
    { label: '+', factor: STATION_ZOOM_STEP, blocked: zoomLevel >= STATION_MAX_ZOOM, name: 'Zoom in' },
    { label: '−', factor: 1 / STATION_ZOOM_STEP, blocked: zoomLevel <= 1, name: 'Zoom out' },
  ];
  return (
    <div className="station-zoom" style={{ position: 'absolute', top: 8, right: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
      {items.map(({ label, factor, blocked, name }) => (
        <button
          key={name}
          type="button"
          aria-label={name}
          disabled={disabled || blocked}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); onZoom(factor); }}
          style={btnStyle(blocked)}
        >
          {label}
        </button>
      ))}
      {canPan && (
        <button
          type="button"
          aria-label="Reset zoom"
          disabled={disabled}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); onReset(); }}
          style={btnStyle(false, 34, 14)}
        >
          1×
        </button>
      )}
    </div>
  );
}

export function StationSelectedControls({
  noun = 'station',
  selected, showStatuses, statusEntries, statusLabel, statusOf, armedMoveKey,
  canUndoMove, disabled, dark, ink, mutedInk, hairline, accent, chipStyle,
  onSetStatus, onToggleArmMove, onNudge, onUndoMove, onRemove,
}) {
  const nudgeStyle = {
    minWidth: 38,
    height: 38,
    borderRadius: 8,
    border: `1px solid ${hairline}`,
    background: 'transparent',
    color: ink,
    fontSize: 14,
    fontWeight: 500,
    cursor: disabled ? 'default' : 'pointer',
    opacity: disabled ? 0.5 : 1,
    touchAction: 'manipulation',
  };
  return (
    <>
      <span style={{ fontSize: 14, color: mutedInk }}>Station {selected.number}:</span>
      {showStatuses && statusEntries.map(([status, meta]) => (
        <button
          key={status}
          type="button"
          disabled={disabled}
          onClick={() => { if (!disabled) onSetStatus(selected.key, status); }}
          style={chipStyle(statusOf(selected.key) === status, meta.color)}
        >
          {statusLabel(status)}
        </button>
      ))}
      {selected.shape && (
        <>
          <button
            type="button"
            disabled={disabled}
            onClick={onToggleArmMove}
            style={chipStyle(armedMoveKey === selected.key, accent)}
          >
            Move pin
          </button>
          <span role="group" aria-label={`Fine-adjust ${noun} ${selected.number}`} style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
            {STATION_NUDGE_BUTTONS.map(({ label, name, dx, dy }) => (
              <button key={name} type="button" aria-label={name} disabled={disabled} onClick={() => onNudge(dx, dy)} style={nudgeStyle}>
                {label}
              </button>
            ))}
          </span>
          {canUndoMove && (
            <button type="button" disabled={disabled} onClick={onUndoMove} style={chipStyle(false, accent)}>
              Undo move
            </button>
          )}
        </>
      )}
      <button
        type="button"
        disabled={disabled}
        onClick={onRemove}
        style={{ padding: '4px 12px', borderRadius: 8, fontSize: 14, fontWeight: 500, cursor: disabled ? 'default' : 'pointer', background: 'transparent', color: dark ? '#f87171' : '#b91c1c', border: `1px solid ${dark ? '#7f1d1d' : '#fecaca'}`, opacity: disabled ? 0.5 : 1 }}
      >
        {selected.id ? `Retire ${noun}` : 'Remove'}
      </button>
    </>
  );
}
