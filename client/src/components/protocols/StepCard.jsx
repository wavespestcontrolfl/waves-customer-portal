// admin-ui-standard: v1
import React from "react";
import BedBugCard from "./BedBugCard";
import BeeWaspCard from "./BeeWaspCard";
import BoraCareCard from "./BoraCareCard";
import FleaCard from "./FleaCard";
import LawnCard from "./LawnCard";
import MosquitoCard from "./MosquitoCard";
import PalmInjectionCard from "./PalmInjectionCard";
import PestCard from "./PestCard";
import PretreatCard from "./PretreatCard";
import RoachCard from "./RoachCard";
import TermiteBaitCard from "./TermiteBaitCard";
import TermiteFoamCard from "./TermiteFoamCard";
import TermiteInspectionCard from "./TermiteInspectionCard";
import TreeShrubCard from "./TreeShrubCard";
import TrenchingCard from "./TrenchingCard";
import WdoCard from "./WdoCard";

// The step-by-step cards, by the key each has on a procedure and on an SOP (server/services/step-cards.js).
const CARDS = {
  pretreat: PretreatCard,
  treeShrub: TreeShrubCard,
  flea: FleaCard,
  baitStations: TermiteBaitCard,
  lawn: LawnCard,
  pestCard: PestCard,
  palm: PalmInjectionCard,
  bedBug: BedBugCard,
  roachCard: RoachCard,
  foam: TermiteFoamCard,
  trenching: TrenchingCard,
  mosquito: MosquitoCard,
  beeWasp: BeeWaspCard,
  boraCare: BoraCareCard,
  termiteInspection: TermiteInspectionCard,
  wdo: WdoCard,
};

/** The key of the step card a procedure or an SOP has, or undefined. */
export const stepCardKey = (of) => Object.keys(CARDS).find((key) => of?.[key]);

/** The step card of `of`, a procedure or an SOP that has one. The other props go to the card, which takes the ones it has a use for. */
export default function StepCard({ of, ...props }) {
  const key = stepCardKey(of);
  const Card = CARDS[key];
  return <Card card={of[key]} {...props} />;
}
