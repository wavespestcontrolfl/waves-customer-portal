'use strict';

// Any number or word that can be about pay (services/claude-done.js, services/saved-answers.js). Too many is the safe mistake.
const MAYBE_PAY = /\d|[$%]|\b(?:\w*pa(?:y|id)\w*|stipends?|allowances?|per diem|gratuit\w*|spiffs?|severance|garnish\w*|retirement|401k?|insurance|wages?|salar\w*|commission\w*|bonus\w*|hour\w*|overtime|offer\w*|compensat\w*|rates?|tips?|reimburs\w*|mileage|pto|vacation|holidays?|leave|sick|benefits?|raises?|incentives?|rewards?|deduct\w*|earn\w*|money|dollars?|cash|split|share\w*|deposit\w*|half|double|percent\w*|receive\w*|sales?|sold|target\w*|quota\w*|loans?|advance\w*|fines?|charg\w*|cost\w*|fees?|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|triple|premium\w*|tax\w*|withh\w*|days? off|time off|comp|profit\w*|accru\w*|equity|stock options?|one|per|amounts?|differential\w*|flat|gets?|given|owed?|draws?|1099|w-?2)\b/i;

const maybePay = (words) => MAYBE_PAY.test(words);

module.exports = { maybePay };
