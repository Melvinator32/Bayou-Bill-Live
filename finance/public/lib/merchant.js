// Merchant recognition: turn noisy bank descriptors into a clean counterparty name,
// with a default category and review hints for common vendors.

const KNOWN = [
  // [regex, display name, default category, flags]
  [/printify/i, 'Printify', 'cogs_product'],
  [/\betsy\b/i, 'Etsy', 'marketplace_fees'],
  [/squarespace/i, 'Squarespace', 'hosting_domains'],
  [/\bsquare\b|squareup|sq \*/i, 'Square', null],
  [/openai|chatgpt/i, 'OpenAI (ChatGPT)', 'ai_subscriptions'],
  [/anthropic|claude\.ai/i, 'Anthropic (Claude)', 'ai_subscriptions'],
  [/midjourney/i, 'Midjourney', 'ai_subscriptions'],
  [/perplexity/i, 'Perplexity', 'ai_subscriptions'],
  [/cursor|anysphere/i, 'Cursor', 'ai_subscriptions'],
  [/lovable/i, 'Lovable', 'ai_subscriptions'],
  [/cloudflare/i, 'Cloudflare', 'hosting_domains'],
  [/namecheap/i, 'Namecheap', 'hosting_domains'],
  [/godaddy/i, 'GoDaddy', 'hosting_domains'],
  [/porkbun/i, 'Porkbun', 'hosting_domains'],
  [/\bwix\b/i, 'Wix', 'hosting_domains'],
  [/vercel/i, 'Vercel', 'hosting_domains'],
  [/netlify/i, 'Netlify', 'hosting_domains'],
  [/github/i, 'GitHub', 'software'],
  [/supabase/i, 'Supabase', 'database_services'],
  [/planetscale|neon\.tech|mongodb/i, 'Database service', 'database_services'],
  [/google \*?workspace|gsuite|google \*gsuite/i, 'Google Workspace', 'software'],
  [/google \*?ads|google ads/i, 'Google Ads', 'advertising'],
  [/facebk|facebook|meta ads|meta platforms/i, 'Meta Ads', 'advertising'],
  [/pinterest/i, 'Pinterest Ads', 'advertising'],
  [/erank/i, 'eRank', 'marketing_tools'],
  [/mailchimp|klaviyo|convertkit|kit\.com|beehiiv/i, 'Email marketing tool', 'marketing_tools'],
  [/canva/i, 'Canva', 'software'],
  [/adobe/i, 'Adobe', 'software'],
  [/figma/i, 'Figma', 'software'],
  [/notion/i, 'Notion', 'software'],
  [/zoom\.us|zoom video/i, 'Zoom', 'software'],
  [/microsoft|msft/i, 'Microsoft', 'software'],
  [/dropbox/i, 'Dropbox', 'software'],
  [/intuit|quickbooks/i, 'Intuit', 'software'],
  [/legalzoom|northwest registered|zenbusiness/i, 'Registered agent / legal', 'legal_professional'],
  [/la sec(retary)? of state|sos\.la\.gov|geauxbiz/i, 'Louisiana Secretary of State', 'taxes_licenses'],
  [/usps|stamps\.com|pirate ?ship/i, 'Shipping', 'supplies', 'review'],
  [/ups\b|fedex/i, 'Shipping', 'supplies', 'review'],
  [/amazon|amzn/i, 'Amazon', null, 'personal'],
  [/apple\.com|itunes/i, 'Apple', null, 'personal'],
  [/costco|walmart|target\b|kroger|whole foods|trader joe|rouses|winn-dixie/i, 'Retail store', null, 'personal'],
  [/netflix|spotify|hulu|disney\+|youtube premium|hbo|max\.com/i, 'Streaming', 'personal', 'personal'],
  [/uber eats|doordash|grubhub|restaurant|cafe|coffee|starbucks|bar & grill|pizza/i, 'Restaurant', 'meals', 'meals'],
  [/delta air|united air|southwest|american air|airbnb|hotel|marriott|hilton|hyatt/i, 'Travel', 'travel', 'review'],
  [/uber|lyft/i, 'Rideshare', 'travel', 'review'],
  [/shell oil|exxon|chevron|circle k|valero|gas station/i, 'Fuel', 'car_truck', 'mixed_use'],
  [/verizon|at&t|t-mobile|cox comm|xfinity|comcast|entergy/i, 'Utility / phone', 'utilities', 'mixed_use'],
  [/venmo|zelle|cash app|paypal/i, 'Peer payment', null, 'review'],
  [/atm withdrawal|atm /i, 'ATM withdrawal', null, 'review'],
];

const NOISE = [
  /\b(pos|debit card|debit|credit|purchase|card purchase|recurring|ach|ppd|ccd|web|id:?\s*\S+|des:|indn:|co id:?\s*\S+)\b/gi,
  /\b(x{2,}\d+|\d{4,})\b/g,          // card numbers, store numbers, refs
  /\b\d{2}\/\d{2}\b/g,               // embedded dates
  /\s+[A-Z]{2}\s*$/,                 // trailing state code
  /[#*]+/g,
];

export function cleanDescription(desc) {
  let s = String(desc || '');
  for (const re of NOISE) s = s.replace(re, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

/** Key used to group charges from the same merchant (recurring detection, rules). */
export function merchantKey(desc) {
  return cleanDescription(desc).toLowerCase().replace(/[^a-z ]/g, '').split(' ').filter(Boolean).slice(0, 3).join(' ');
}

/** Returns { name, key, category_id|null, flag|null } */
export function recognizeMerchant(desc) {
  for (const [re, name, category, flag] of KNOWN) {
    if (re.test(desc)) return { name, key: name.toLowerCase(), category_id: category, flag: flag || null };
  }
  const cleaned = cleanDescription(desc);
  const name = cleaned.split(' ').slice(0, 4).join(' ');
  const pretty = name.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());
  return { name: pretty || desc, key: merchantKey(desc), category_id: null, flag: null };
}
