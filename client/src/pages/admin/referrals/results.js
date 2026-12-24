// admin-ui-standard: v1
// What the page says after an action, from what the server answered: [text, isProblem]. A problem line stays
// on the page until the next line or another tab.
import { fd, words } from "./parts";

export const enrolledNotice = (r) => {
  if (r.household) return ["Already enrolled through their household.", false];
  return [r.alreadyEnrolled ? "Already enrolled." : "Promoter enrolled", false];
};

export const convertedNotice = (r) => {
  if (r.alreadyConverted) return [`Nothing changed. This referral is already ${words(r.status).toLowerCase()}.`, true];
  if (r.requiresServiceCompletion) return ["Referral converted. The reward waits for the friend's first service.", false];
  return [`Referral converted. ${fd(r.rewardDollars)} added to the referrer's referral balance.`, false];
};

export const submittedNotice = (r) => (r.referral?.sms_sent === false
  ? ["Referral saved. The invite text did not send: it shows as Text failed in the queue.", true]
  : ["Referral submitted", false]);
