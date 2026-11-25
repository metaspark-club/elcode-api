// English price detection is heuristic. Look for currencies, explicit price wording,
// and amounts billed per unit. A percentage by itself is not a price.
const amount = String.raw`\p{Nd}+(?:[.,]\p{Nd}+)*`;
const endOfAmount = String.raw`(?!\p{Nd}|[.,]\p{Nd}|\s*%)`;
const currencyCode = String.raw`(?:USD|EGP|EUR|GBP|AED|SAR|CAD|AUD|JPY|CNY|INR|CHF|LE|L\.E|Rs)`;
const currencyWord = String.raw`(?:dollars?|euros?|pounds?|riyals?|dirhams?|yen|rupees?|cents?)`;
const rates = String.raw`(?:hours?|days?|weeks?|months?|years?|sessions?|terms?|visits?|persons?|items?|units?)`;
const spokenAmount = String.raw`(?:one|two|three|four|five|six|seven|eight|nine|ten|a)\s+(?:hundred|thousand|million)`;
const ratePrefix = String.raw`(?<!\b(?:maximum(?: of)?|up to|at most)\s+)(?<![\w\p{Nd}.,:])`;
const pricePatterns = [
  new RegExp(
    String.raw`(?:\p{Sc}|\b${currencyCode}\.?)\s*${amount}${endOfAmount}(?!\s+budget\b)`,
    'iu',
  ),
  new RegExp(
    String.raw`(?<![\w.,])${amount}\s*(?:\p{Sc}|(?:${currencyCode}|${currencyWord})\b)`,
    'iu',
  ),
  new RegExp(
    String.raw`\b(?:prices?|priced|pricing|costs?|fees?|fares?|charges?|subscriptions?|tuition|retails?|sells? for|pay|starting at)\b(?:\s+(?:is|are|at|of|from|for|only|just)\b)*\s*(?:[:=]\s*)?${amount}${endOfAmount}(?!:\p{Nd}{2}\b)`,
    'iu',
  ),
  new RegExp(
    String.raw`${ratePrefix}${amount}(?:\s+(?:per|an?)\s+${rates}|\s*/\s*${rates}|\s+(?:hourly|daily|weekly|monthly|yearly|annually))\b`,
    'iu',
  ),
  new RegExp(
    String.raw`\b(?:costs?|charges?|fees?)\s+(?:(?:is|are|of)\s+)?${spokenAmount}\s+${currencyWord}\b|\b${spokenAmount}\s+${currencyWord}\s+per\s+${rates}\b`,
    'iu',
  ),
];

export function containsPrice(...values: (string | null | undefined)[]) {
  return values.some((value) => {
    const text = value?.replace(/\p{White_Space}/gu, ' ');
    return text !== undefined && pricePatterns.some((pattern) => pattern.test(text));
  });
}
