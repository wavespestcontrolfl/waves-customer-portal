import { WAVES_ADDRESS_LINE } from "../../constants/business";
import { formatETDateOnly } from "../../lib/timezone";

// The words of Bids > Contracts: each step's button, its box and the email the office starts from.
export const contractDay = (value) => formatETDateOnly(value, { month: "short", day: "numeric", year: "numeric" });
export const STEP = { pricing: "Pricing", ask: "Ask", write: "Write" };
export const STEP_TITLE = { pricing: "Request old pricing", ask: "Ask about the new bid", write: "Write to the HOA" };

const signed = (text) => `Hello,\n\n${text}\n\nThank you,\nWaves Pest Control`;
const EMAIL = {
  pricing: (c) => [
    `Public records request: ${c.name}`,
    signed(`Under Florida's public records law, Chapter 119, please send these records for "${c.name}"${c.holder ? `, now held by ${c.holder}` : ""}:\n\n1. The current contract and any renewals\n2. The bid tabulation\n3. The winning proposal\n\nEmail copies are fine. Please tell me first if there is a fee.`),
  ],
  ask: (c) => [
    `${c.name}: next bid`,
    signed(`The current contract for "${c.name}" ${c.days_left < 0 ? "appears to have ended" : "appears to end"} ${contractDay(c.ends_on)}. Do you plan to bid it again, and when would the bid go out?\n\nPlease add Waves Pest Control to the list of vendors you notify.`),
  ],
  // An offer to an association is advertising, so it carries our address and a way to say no (CAN-SPAM).
  write: (c) => [
    `Lawn and pest proposal for ${c.buyer}`,
    `${signed("We care for lawns and handle pest control for communities near you. If the board is reviewing its lawn and pest contract, we would like to walk the property and send a proposal.\n\nWho should we speak with, and when does the board next meet?")}\n${WAVES_ADDRESS_LINE}\n\nIf you would rather not hear from us, reply and we will not write again.`,
  ],
};

export function firstDraft(contract) {
  const [subject, message] = EMAIL[contract.step](contract);
  return { to: contract.email || "", subject, message };
}
