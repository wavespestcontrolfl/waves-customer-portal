// admin-ui-standard: v1
import { useEffect } from 'react';
import { useStaffChatRead } from './StaffChat';

/** The address of the owner's messages with a technician, by their id. None where Message office is off for this login. */
export default function useStaffMessageLink() {
  const { data, load } = useStaffChatRead('/admin/staff-chat/threads');
  useEffect(() => { void load(); }, [load]);
  // Someone with no messages yet is only among the technicians: their thread opens empty.
  const ids = new Set([...(data?.threads || []).map((thread) => thread.technicianId), ...(data?.technicians || []).map(({ id }) => id)]);
  return (technicianId) => (ids.has(technicianId) ? `/admin/communications#tab=sms&staff=${encodeURIComponent(technicianId)}` : null);
}
