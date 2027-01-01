// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { useSuggestedTip } from './useTipBlogPairing';

const library = { line: 'pest', ownTipsOnly: true, groups: [{ id: 'for_service', tips: [{ id: 'spots', needsBait: true }, { id: 'boxes' }] }] };
const open = () => renderHook(({ gelBait }) => {
  const [form, setForm] = useState({ tipId: '', customTip: '' });
  useSuggestedTip({ library, gelBait, setForm });
  return { form, setForm };
}, { initialProps: { gelBait: false } });

describe('the starting tip and gel bait', () => {
  it('speaks of the bait only while gel bait is on the visit', () => {
    const { result, rerender } = open();
    expect(result.current.form.tipId).toBe('boxes');
    rerender({ gelBait: true });
    expect(result.current.form.tipId).toBe('spots');
    rerender({ gelBait: false });
    expect(result.current.form.tipId).toBe('boxes');
  });

  it.each([['picked another', { tipId: 'mine', customTip: '' }], ['took it off', { tipId: '', customTip: '' }], ['typed one', { tipId: '', customTip: 'Call me' }]])(
    'leaves the tip alone once the technician %s', (_what, form) => {
      const { result, rerender } = open();
      act(() => result.current.setForm(form));
      rerender({ gelBait: true });
      expect(result.current.form).toEqual(form);
    });
});
