// One switchboard for phone alerts. Detection, scoring and the pages never read
// it: a muted alert is still found, recorded and shown, it only stays off the
// phone. To bring one back, delete its line from MUTED.
//
// Kwame, 2026-12-21: "turn off alerts that dont add much/i cant use the infor
// for trade or decision making" (lab DECISIONS L54). The test for each: does it
// change what he would do, and does its own record support that?
export const FOLLOWED = new Set(['XLM', 'NEAR', 'BTC', 'ETH', 'SOL', 'XRP', 'HBAR', 'ARB', 'HYPE']);

export const MUTED = Object.freeze({
  'five-minute-watch': 'NEAR, XLM, BTC, ETH setups: 278 of 1,997 replayed alerts reached their mark, 1,028 failed first, the average move was against them',
  'move-building': 'coins he does not follow; 12% moves came up (85) about as often as down (93)',
  burst: 'after 67 alerts, 6 rose 30% or more, 8 fell 20% or more, 23 were higher a day later',
  standout: '3 of 18 alerts kept pulling away',
  'calm-creep': '2 of 7 continued; the pattern is no better than ordinary days in 2026 (lab P-30)',
  consolidation: 'a tight range is followed by a calmer day and gives no direction (lab P-29)',
  'best-hour': 'the average gain in the hour is smaller than the cost of the trade',
  'forecast-top': 'reaching the forecast top is not a top (docs/DAY_ZONES_AND_BOXES.md)',
  'big-move-list': 'which coins may move 12%, direction unknown',
  'missed-moves': 'moves already over',
  'positioning-builds': 'no direction; moves after long builds were only about 10% bigger (lab E028)',
  'positioning-digest': 'no direction (lab E028)',
  'pick-board': 'research only: Codex and Claude picks side by side, recorded, not sent (docs/PICK_BOARD.md)'
});

// Alerts that stay on, for the record and the tests.
export const ON = Object.freeze({
  'todays-map': 'daily: price, the low and high reached 1 day in 5, setups',
  'level-touch': 'price reached its 1-in-5 low or high for the day',
  'buy-watch': 'price near the low for the day',
  'volume-warning': 'coins he holds or follows, and the strongest class on coins with futures',
  'volume-followup': 'an hour later, only when volume is still hot and the price has held',
  'sudden-move': 'followed coins and the whole market',
  ranges: 'once a day, 12:00 UTC',
  positions: 'his own trades, liquidation risk, the bot',
  news: 'exchange listings, delistings and hacks',
  trend: 'trend turns, average crosses, weekly story, cycle and simulation notes',
  'season-check': 'once a day, research: how each coin did at this time of year, and how the last forecasts turned out (Kwame, 2026-12-26)',
  problems: 'data or job failures'
});

export const phoneOn = (kind) => !Object.hasOwn(MUTED, kind);
export const phone = (kind, post) => (phoneOn(kind) ? post : null);

// Volume exhaustion has the best live record of any alert (76% lower a day on),
// but about 20 coins a day carry one. Lower three days later: 66% at strength 0
// or 1, 83% at 4, 87% at 5, against 55% for an ordinary hour (exhaustion-gauge).
// The top class on a coin with futures is the part he can act on, and a
// warning on a coin he holds always rings.
// Without the hour's futures reading the grade is out of 4 and the missing sign
// could be the one that lifts it, so an unread hour rings from 3: a gap in our
// data must never look like a quiet market.
export const STRONG_WARNING = 4;
export const warningToPhone = ({ symbol, strength, held = false, futuresUnread = false }) => {
  if (held || FOLLOWED.has(symbol)) return true;
  if (futuresUnread) return !(Number(strength?.score) < STRONG_WARNING - 1);
  return Boolean(Number.isFinite(strength?.futuresGap) && Number.isFinite(strength.score) && strength.score >= STRONG_WARNING);
};
// One hour after a warning, only one state tells him something new: volume still
// hot with the price holding came before the largest squeezes and then the
// largest falls. The other two repeat the warning.
export const followupToPhone = (state) => state === 'hotHeld';
export const RANGE_PHONE_HOURS = Object.freeze([12]);
