// What counts as fintech, in one place: the daily generator uses it to pick
// items for the fintech lane, and the site uses it to fill /fintech from the
// whole archive. No network or file access, so tests can exercise it directly.

// Any one of these in a headline or summary makes the story fintech.
const STRONG = new RegExp(
  `\\b(?:${[
    "fin-?techs?", "mobile money", "m-?pesa", "airtel money", "momo psb",
    "e-?wallets?", "digital wallets?", "mobile wallets?", "virtual cards?",
    "digital (?:bank|banks|banking|lenders?|lending|loans?|payments?|finance|credit|currency|currencies)",
    "e-?cedi", "e-?naira", "cbdcs?", "neobanks?", "open banking", "agency banking", "instant payments?",
    "payments? (?:service|system|platform|provider|gateway|processor|rail|app|startup|infrastructure|firm|compan(?:y|ie))s?",
    "cross-border payments?", "digital remittances?",
    "remittance (?:market|startup|platform|app|service|fee|cost|corridor|firm)s?",
    "stablecoins?", "buy now,? pay later", "bnpl", "insurtechs?", "cashless",
    "paystack", "flutterwave", "moniepoint", "opay", "palmpay", "chipper cash", "papss",
  ].join("|")})\\b`,
  "i",
);

// These turn up in passing in macro and migration stories ("gold, crypto and
// dollar holdings"), so they only count when the headline itself is about them.
const HEADLINE_ONLY = /\b(?:crypto(?:currency|currencies)?|virtual assets?|kuda|momo)\b/i;

export function isFintech({ title = "", summary = "", topic = "" } = {}) {
  return topic === "fintech" || STRONG.test(`${title} ${summary}`) || HEADLINE_ONLY.test(title);
}
