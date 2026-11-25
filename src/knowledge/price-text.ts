// English price detection is heuristic. Look for currencies, explicit price wording,
// and amounts billed per unit. A percentage by itself is not a price.
const amount = String.raw`\p{Nd}+(?:[.,]\p{Nd}+)*`;
const endOfAmount = String.raw`(?!\p{Nd}|[.,]\p{Nd}|\s*%)`;
const currencyCode = String.raw`(?:USD|EGP|EUR|GBP|AED|SAR|CAD|AUD|JPY|CNY|INR|CHF|LE|L\.E|Rs)`;
const currencyWord = String.raw`(?:dollars?|euros?|pounds?|riyals?|dirhams?|yen|rupees?|cents?)`;
const rates = String.raw`(?:hours?|days?|weeks?|months?|years?|sessions?|terms?|visits?|persons?|items?|units?)`;
const spokenAmount = String.raw`(?:one|two|three|four|five|six|seven|eight|nine|ten|a)\s+(?:hundred|thousand|million)`;
/** A spoken number such as `ten`, `twenty-five` or `five hundred`. */
const spokenNumber = String.raw`(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)(?:[\s-]+|\b))+`;
/** Weight wording, where `pounds` is a mass, not money. */
const weightPrefix = String.raw`(?<!\b(?:weigh\w*|lift\w*|lose|loses|losing|lost|gain\w*|carr\w*|press\w*|squat\w*)\s+(?:about\s+|around\s+|over\s+|under\s+|up to\s+)?)`;
const ratePrefix = String.raw`(?<!\b(?:maximum(?: of)?|up to|at most)\s+)(?<![\w\p{Nd}.,:])`;
const pricePatterns = [
  new RegExp(
    String.raw`(?:\p{Sc}|\b${currencyCode}\.?)\s*${amount}${endOfAmount}(?!\s+budget\b)`,
    'iu',
  ),
  new RegExp(
    String.raw`${weightPrefix}(?<![\w.,])${amount}\s*(?:\p{Sc}|(?:${currencyCode}|${currencyWord})\b)`,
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
  new RegExp(String.raw`${weightPrefix}\b${spokenNumber}\s*${currencyWord}\b`, 'iu'),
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
