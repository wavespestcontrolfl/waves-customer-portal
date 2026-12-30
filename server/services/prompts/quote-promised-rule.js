// What quote_promised means, in one place: the call extractor's own rule text. The nightly
// call audit grades production by the same words: with no rule of its own it counted a
// booked free inspection as a promised quote (2026-12-30).
const QUOTE_PROMISED_RULE = `- quote_promised: true ONLY when the AGENT commits to send a quote/estimate AFTER the call ("we'll send you a quote this afternoon", "I'll email you an estimate", "we'll text you pricing"). A price merely spoken on the call is NOT a promised quote. The promise does not need the word "quote": staff who cannot give the price on the call and say that someone will text, call or email the caller back WITH it ("I don't know what he charges, I'll have him text you back on that") have promised a quote. This field means WORK IS STILL OWED to the caller after hangup — set it even when an appointment was also booked, and set the quote_promised triage flag with it.`;

module.exports = { QUOTE_PROMISED_RULE };
