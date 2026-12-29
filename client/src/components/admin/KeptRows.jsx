import { useState } from "react";
import { HoldUntilFresh, PhoneListLoading } from "../../hooks/usePhoneListReturn";

// The rows of a useKeptRead, in the place they will keep: the last copy at once, locked while a read is under way (`held`),
// a placeholder when there is none, and `failed(message, retry)` when the newest read failed.
export default function KeptRows({ read, what, held = !read.fresh, failed, children }) {
  const [retrying, setRetrying] = useState(false);
  const retry = () => { setRetrying(true); void read.reread().then(() => setRetrying(false)); };
  if (read.error && !retrying) return failed(read.error.message, retry);
  if (read.value === undefined || retrying) return <PhoneListLoading>Loading {what}…</PhoneListLoading>;
  return <HoldUntilFresh held={held}>{children}</HoldUntilFresh>;
}
