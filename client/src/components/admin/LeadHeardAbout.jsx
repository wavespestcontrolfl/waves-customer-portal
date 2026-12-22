import { useState } from "react";
import { Field, Select } from "../ui";

// "How did you find us?" answers (leads.heard_about). Keys match the server's
// list (server/services/heard-about.js) and the website form's options.
const HEARD_ABOUT_LABELS = {
  google_search: "Google search",
  google_maps: "Google Maps / Business Profile",
  chatgpt: "ChatGPT",
  other_ai: "Another AI assistant",
  facebook_instagram: "Facebook or Instagram",
  facebook_group: "Facebook group",
  nextdoor: "Nextdoor",
  yelp: "Yelp",
  friend_neighbor: "Friend or neighbor",
  truck_yard_sign: "Truck or yard sign",
  other: "Other",
};

export function HeardAboutSelect({ value, onChange, disabled, error, help = "What the customer told you.", className }) {
  return (
    <Field label="How did you find us?" help={help} error={error} className={className}>
      <Select value={value || ""} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
        <option value="">Not recorded</option>
        {Object.entries(HEARD_ABOUT_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </Select>
    </Field>
  );
}

// The box on a lead's record: a pick saves at once, and a refused save puts the old answer back.
export default function LeadHeardAbout({ lead, save }) {
  const [picked, setPicked] = useState(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const pick = async (answer) => {
    setPicked(answer);
    setError("");
    setSaved(false);
    try {
      await save(answer);
      setSaved(true);
    } catch (e) {
      setError(`Not saved. ${e.message}`);
    }
    setPicked(null);
  };
  return (
    <div className="my-3 max-w-sm">
      <HeardAboutSelect value={picked ?? lead.heard_about} onChange={pick} disabled={picked !== null} error={error}
        help={saved ? "Saved." : "What the customer told you. Saves when you pick."} />
      {lead.heard_about_prompt && <p className="mb-0 mt-1">Asked: <span className="text-zinc-900">&ldquo;{lead.heard_about_prompt}&rdquo;</span></p>}
    </div>
  );
}
