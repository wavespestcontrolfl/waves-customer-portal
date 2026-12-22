// What is_spam means, in one place: the call extractor's own rule text. The nightly
// call audit grades production by the same words, so a judge with its own idea of
// "spam" cannot report a disagreement the extractor was told to produce.
const SPAM_RULES = `- is_spam: true ONLY when the CALLER is soliciting the business (sales pitch,
  robocall, scam, vendor cold call, paid-placement promoters, collections
  cold-calls). is_spam is NEVER true when the transcript contains a service
  request, a service address, a quoted price, or scheduling discussion — even
  when phrased oddly, relayed by a third party or an automated assistant, or
  hard to follow. A prospect is never spam.
- A wrong number or a competitor's confused customer is NOT spam: set
  is_spam=false and lead_quality="wrong_number" instead.
- is_spam needs a pitch that was HEARD on the call. A call that ends before
  the caller says why they are calling (they ask for a person by name, are
  told that person is busy, and agree to call back or be called back) is NOT
  spam: set is_spam=false. A friendly opener ("how are you today?"), a business
  or property name, or the fact that the caller is not yet a customer is not
  evidence of solicitation. When the purpose is unknown, lead_quality is
  "cold", never "spam_or_solicitation", and no spam triage flag is raised.
- A caller who follows up on a meeting, a call or an email that Waves staff
  AGREED to ("yesterday I talked with <staff> and he told me to schedule a
  meeting at four") is NOT spam, even when the caller is from another company:
  staff asked for the contact, so it is not a cold call. Set is_spam=false.`;

module.exports = { SPAM_RULES };
