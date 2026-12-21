// admin-ui-standard: v1
import { Button } from "../../../components/ui/Button";

// After a send whose result is accepted or unknown: the answers are yellow,
// and two answers split the row 50/50.
export default function EmailSendOutcome({ attempt, onResolve }) {
  if (!attempt || attempt.status === "running") return null;
  const accepted = attempt.status === "provider_accepted";
  const answers = accepted ? [["sent", "Dismiss accepted send"]] : [["sent", "I checked Sent: it was sent"], ["not_sent", "I checked Sent: it was not sent"]];
  return <div role="alert" className="mt-2 rounded-md border-hairline border-zinc-200 p-3 text-14 text-ink-primary">
    <p className="m-0 mb-2">{accepted
      ? "Gmail accepted this email. Do not send it again."
      : "Email outcome unknown. Check the connected Gmail account’s Sent folder before deciding whether to retry."}</p>
    <div className={answers.length > 1 ? "grid grid-cols-2 gap-2" : "grid md:flex"}>
      {answers.map(([outcome, label]) => <Button key={outcome} onClick={() => onResolve(outcome)}>{label}</Button>)}
    </div>
  </div>;
}
