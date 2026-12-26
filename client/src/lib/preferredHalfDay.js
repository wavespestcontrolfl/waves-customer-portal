// The portal and the office ask for a half day. Rows saved from the older four windows show as the half they fall in.
export const preferredHalfDay = (time) => ({ early_morning: 'morning', midday: 'afternoon' }[time] || time);
