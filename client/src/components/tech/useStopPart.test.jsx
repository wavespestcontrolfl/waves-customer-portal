// What the lawn page tells a stop's sheet about its button.
// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useStopPart } from './useStopPart';

const actionFor = (barAction) => {
  const onPart = vi.fn();
  renderHook(() => useStopPart({ note: '', onPart, bodyRef: { current: null } }, { missing: 'x', touched: true, barAction, buildBody: () => ({}), setForm: vi.fn() }));
  return onPart.mock.lastCall[0].action;
};

describe('the button on the last page of a stop', () => {
  it('stays Done when the front photo is missing: the photo has its own Add', () => {
    expect(actionFor({ label: 'Add Front photo', addsPhoto: true, onClick: vi.fn() })).toBeNull();
  });

  it('is Confirm photos while the photos wait for that', () => {
    expect(actionFor({ label: 'Confirm photos', onClick: vi.fn() })).toMatchObject({ label: 'Confirm photos', disabled: false });
  });
});
