// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  WAVES_VOICE_COMMANDS,
  WAVES_VOICE_EVENT,
  dispatchVoiceCommand,
  matchSpokenVoiceCommand,
  normalizeVoiceCommand,
} from './wavesVoiceCommands';

describe('wavesVoiceCommands', () => {
  it('exposes exactly the 5 approved Tier 1 commands and blocks unsafe or dropped ones', () => {
    expect(WAVES_VOICE_COMMANDS.map((c) => c.id)).toEqual([
      'close_stop',
      'what_remains',
      'what_did_we_promise',
      'need_office_help',
      'next_stop',
    ]);
    for (const allowed of ['close_stop', 'WHAT_REMAINS', ' what_did_we_promise ', 'need_office_help', 'next_stop']) {
      expect(normalizeVoiceCommand(allowed)).toBe(allowed.trim().toLowerCase());
    }
    for (const blocked of ['en_route', 'send_sms', 'send_text', 'gate_code', 'complete_and_send', '']) {
      expect(normalizeVoiceCommand(blocked)).toBeNull();
    }
  });

  it('matches spoken command phrases deterministically and ignores unsafe text', () => {
    expect(matchSpokenVoiceCommand('Close stop')).toBe('close_stop');
    expect(matchSpokenVoiceCommand('Hey Waves, what remains at this house?')).toBe('what_remains');
    expect(matchSpokenVoiceCommand('Where was I?')).toBe('what_remains');
    expect(matchSpokenVoiceCommand('What did we promise them?')).toBe('what_did_we_promise');
    expect(matchSpokenVoiceCommand('Need office help on this lawn')).toBe('need_office_help');
    expect(matchSpokenVoiceCommand('Message the office')).toBe('need_office_help');
    expect(matchSpokenVoiceCommand('Next stop please')).toBe('next_stop');
    expect(matchSpokenVoiceCommand('Mark me en route and text the customer')).toBeNull();
    expect(matchSpokenVoiceCommand('Give me the gate code')).toBeNull();
  });

  it('dispatches custom event only for allowlisted commands', () => {
    const handler = vi.fn();
    window.addEventListener(WAVES_VOICE_EVENT, handler);
    expect(dispatchVoiceCommand('en_route', 'siriIntent')).toBeNull();
    expect(handler).not.toHaveBeenCalled();

    expect(dispatchVoiceCommand('close_stop', 'chip')).toBe('close_stop');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].detail).toEqual({ command: 'close_stop', source: 'chip' });
    window.removeEventListener(WAVES_VOICE_EVENT, handler);
  });
});
