// admin-ui-standard: v1
import { useRef, useState } from "react";

const EMPTY_REFERRAL = { customerId: "", name: "", phone: "", email: "", address: "", notes: "" };

// The Submit referral draft. `form` is what the page sends; `referrer` is the customer
// behind form.customerId, shown by name and never sent. pick(null) clears the choice.
export function useReferralDraft() {
  const [form, setForm] = useState(EMPTY_REFERRAL);
  const [referrer, setReferrer] = useState(null);
  const nameRef = useRef(null);
  const change = (fields) => setForm((f) => ({ ...f, ...fields }));
  const pick = (customer) => {
    setReferrer(customer);
    change({ customerId: customer?.id || "" });
    if (customer) nameRef.current?.focus();
  };
  const reset = () => {
    setForm(EMPTY_REFERRAL);
    setReferrer(null);
  };
  return { form, referrer, nameRef, change, pick, reset };
}
