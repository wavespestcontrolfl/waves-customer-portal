import { getAdminUser } from './adminAuth';

// Whose saved closeouts this device lists: the verified staff member, else the one the last sign-in saved.
export default function fastCompleteOperatorOf(outlet) {
  const verified = outlet?.user;
  const user = verified?.id ? verified : getAdminUser();
  return String(user?.id || '');
}
