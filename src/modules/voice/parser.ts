import { normalizeUnit, parseLeadingNumber, parseLeadingUnit } from './numberWords';

export type StructuredCommand =
  | { action: 'ADD_PRODUCT'; name: string; unit: string; purchasePrice: string | null; sellingPrice: string; stock: string } // null: not said (staff may leave it to the owner)
  | { action: 'ADD_STOCK'; productName: string; quantity: string; unit?: string; reason?: string }
  | { action: 'REMOVE_STOCK'; productName: string; quantity: string; unit?: string; reason: string }
  | { action: 'STOCK_QUERY'; productName: string }
  | { action: 'PRICE_UPDATE'; productName: string; newPrice: string };

export type ParseResult = { ok: true; command: StructuredCommand } | { ok: false; error: string };

const fmtQty = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(3));
const fmtMoney = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));
const fail = (error: string): ParseResult => ({ ok: false, error });

const clean = (raw: string) =>
  raw.trim().replace(/[.!?]+$/, '').replace(/\s+/g, ' ').replace(/^(?:please|kindly|can you|could you)\s+/i, '').trim();

/** Drops filler from the front of a product name: "of sugar" / "the sugar" -> "sugar". */
const cleanName = (s: string) => s.trim().replace(/^(?:the|of)\s+/i, '').replace(/\s+/g, ' ');

/** "₹52", "Rs. 52", "52 rupees", "52 rs" -> "52". */
const stripCurrency = (s: string) =>
  s.trim().replace(/^(?:₹|rs\.?|inr)\s*/i, '').replace(/\s*(?:rupees?|rupaye|rs\.?|inr|₹)$/i, '').trim();

/** A whole phrase that is just a price; anything left over means we didn't understand it. */
function readPrice(phrase: string): number | null {
  const n = parseLeadingNumber(stripCurrency(phrase));
  return n && n.rest.trim() === '' ? n.value : null;
}

/** "20 kilograms", "twenty kg of sugar", "500 grams sugar" -> quantity, optional unit, and whatever follows. */
function parseQuantityAndUnit(phrase: string): { quantity: string; unit?: string; rest: string } | null {
  const q = parseLeadingNumber(phrase.trim());
  if (!q) return null;
  const u = parseLeadingUnit(q.rest);
  return { quantity: fmtQty(q.value), unit: u?.unit, rest: (u ? u.rest : q.rest).trim() };
}

interface StockPhrase {
  quantity: string;
  unit?: string;
  productName: string;
}

/** "20 kg sugar", "20 kg of sugar", "twenty sugar". */
function parseQuantityFirst(phrase: string): StockPhrase | null {
  const r = parseQuantityAndUnit(phrase);
  const productName = r ? cleanName(r.rest) : '';
  return r && productName ? { quantity: r.quantity, unit: r.unit, productName } : null;
}

/** "sugar 20 kg", "sugar 20" (digits only, so product names can't be mistaken for numbers). */
function parseProductFirst(phrase: string): StockPhrase | null {
  const m = phrase.trim().match(/^(.+?)\s+(\d+(?:\.\d+)?)(?:\s*([a-zA-Z]+))?$/);
  if (!m) return null;
  const unit = m[3] ? normalizeUnit(m[3]) : undefined;
  if (m[3] && !unit) return null;
  return { quantity: fmtQty(Number(m[2])), unit: unit ?? undefined, productName: cleanName(m[1]) };
}

type RemoveReason = 'DAMAGE' | 'EXPIRY' | 'MANUAL_REMOVE';
function detectReason(text?: string): RemoveReason {
  const t = (text ?? '').toLowerCase();
  if (/expir/.test(t)) return 'EXPIRY';
  if (/damag|broke|spoil|rott|went bad|leak/.test(t)) return 'DAMAGE';
  return 'MANUAL_REMOVE';
}

const STOCK_SUFFIX = /\s+(?:in|into|to)\s+(?:the\s+|my\s+|our\s+)?(?:stock|inventory)$/;
const FROM_STOCK_SUFFIX = /\s+from\s+(?:the\s+|my\s+|our\s+)?(?:stock|inventory)$/;

const HELP =
  'Command not recognized. Try: "Add <product>, <unit>, purchase price <N> rupees, selling price <N> rupees, stock <N>", "Add <N> <unit> <product> to stock", ' +
  '"Remove <N> <unit> <product> because it is damaged", "How much <product> is available?", or "Change <product> price to <N> rupees". ' +
  'Tip: say the number and unit first, e.g. "20 kg sugar".';

/**
 * Regex/keyword intent parser for vendor commands. English only. It is deliberately forgiving about
 * how things are phrased (optional "rupees", "of", "to stock", several verbs) but never guesses at
 * anything that changes data: every mutating command still goes through product lookup and a
 * confirmation screen before anything is saved. Hindi/Marathi would be an equivalent pattern set
 * selected by a language parameter.
 */
export function parseVendorCommand(raw: string): ParseResult {
  const s = clean(raw);
  const t = s.toLowerCase();

  // "Add Tata Salt, one kilogram, purchase price 24 rupees, selling price 30 rupees, stock 50"
  // The comma-separated parts after the name and unit can come in any order. The purchase price is required:
  // without it there is no way to work out profit.
  if (/^add\s+/i.test(s) && s.includes(',')) {
    const parts = s.replace(/^add\s+/i, '').split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 3) {
      const [name, unitPhrase, ...rest] = parts;
      let purchase: string | undefined;
      let selling: string | undefined;
      let stockPhrase: string | undefined;
      for (const part of rest) {
        let m: RegExpMatchArray | null;
        if ((m = part.match(/^(?:purchase|cost|buying|buy)\s*(?:price|rate)?\s*(?:is|of|at)?\s*(.+)$/i))) purchase = m[1];
        else if ((m = part.match(/^(?:selling\s+|sale\s+|sell\s+)?(?:price|rate)\s*(?:is|of|at)?\s*(.+)$/i))) selling = m[1];
        else if ((m = part.match(/^stock\s*(?:is|of|at)?\s*(.+)$/i))) stockPhrase = m[1];
        else return fail(`Could not understand "${part}". Use parts like "purchase price 24 rupees", "selling price 30 rupees" and "stock 50".`);
      }
      const example = `For example: "Add ${name}, ${unitPhrase}, purchase price 24 rupees, selling price 30 rupees, stock 50".`;
      if (selling === undefined) return fail(`Please also say the selling price. ${example}`);
      if (stockPhrase === undefined) return fail(`Please also say how much stock you have. ${example}`);

      let unitRest = unitPhrase.trim();
      const leading = parseLeadingNumber(unitRest);
      if (leading) unitRest = leading.rest;
      const unit = parseLeadingUnit(unitRest);
      if (!unit) return fail(`Could not recognize a unit (kg, gram, litre, ml, piece) in "${unitPhrase}"`);
      const purchasePrice = purchase === undefined ? null : readPrice(purchase);
      if (purchase !== undefined && purchasePrice === null) return fail(`Could not recognize the purchase price in "${purchase}"`);
      const sellingPrice = readPrice(selling);
      if (sellingPrice === null) return fail(`Could not recognize the selling price in "${selling}"`);
      const stock = parseLeadingNumber(stockPhrase.trim());
      if (!stock) return fail(`Could not recognize a stock quantity in "${stockPhrase}"`);
      return {
        ok: true,
        command: { action: 'ADD_PRODUCT', name: name.trim(), unit: unit.unit, purchasePrice: purchasePrice === null ? null : fmtMoney(purchasePrice), sellingPrice: fmtMoney(sellingPrice), stock: fmtQty(stock.value) },
      };
    }
  }

  // "Change sugar price to 52", "Set the price of sugar to ₹52 rupees"
  const priceMatch =
    t.match(/^(?:change|set|update|make)\s+(?:the\s+)?price\s+of\s+(.+?)\s+(?:to|as|at)\s+(.+)$/) ??
    t.match(/^(?:change|set|update|make)\s+(?:the\s+)?(.+?)\s+price\s+(?:to|as|at)\s+(.+)$/);
  if (priceMatch) {
    const price = readPrice(priceMatch[2]);
    if (price === null) return fail(`Could not recognize a price in "${priceMatch[2]}"`);
    return { ok: true, command: { action: 'PRICE_UPDATE', productName: cleanName(priceMatch[1]), newPrice: fmtMoney(price) } };
  }

  // "Increase sugar stock by 20 kg" / "Reduce rice stock by 2"
  const bump = t.match(/^(increase|raise|top up|restock|decrease|reduce)\s+(?:the\s+)?(.+?)\s+(?:stock\s+)?by\s+(.+)$/);
  if (bump) {
    const amount = parseQuantityAndUnit(bump[3]);
    const productName = cleanName(bump[2]);
    if (!amount || amount.rest || !productName) return fail(`Could not understand the amount in "${bump[3]}"`);
    const adding = ['increase', 'raise', 'top up', 'restock'].includes(bump[1]);
    return {
      ok: true,
      command: adding
        ? { action: 'ADD_STOCK', productName, quantity: amount.quantity, unit: amount.unit }
        : { action: 'REMOVE_STOCK', productName, quantity: amount.quantity, unit: amount.unit, reason: 'MANUAL_REMOVE' },
    };
  }

  // "Add 20 kilograms sugar to stock", "add 20 kg of sugar", "add sugar 20 kg to the stock"
  const add = t.match(/^(?:add|received?|put)\s+(.+)$/);
  if (add && !add[1].includes(',')) {
    const body = add[1].replace(STOCK_SUFFIX, '');
    const parsed = parseQuantityFirst(body) ?? parseProductFirst(body);
    if (!parsed) return fail(`Could not understand the quantity/product in "${add[1]}"`);
    return { ok: true, command: { action: 'ADD_STOCK', ...parsed } };
  }

  // "Remove 500 grams sugar because it is damaged", "remove 2 kg rice as expired", "discard 1 kg rice"
  const remove = t.match(/^(?:remove|discard|throw away|take out|deduct)\s+(.+)$/);
  if (remove) {
    const m = remove[1].replace(FROM_STOCK_SUFFIX, '').match(/^(.+?)(?:\s+(?:because|since|due to|as)\s+(.+))?$/);
    const parsed = m ? (parseQuantityFirst(m[1]) ?? parseProductFirst(m[1])) : null;
    if (!parsed) return fail(`Could not understand the quantity/product in "${remove[1]}"`);
    return { ok: true, command: { action: 'REMOVE_STOCK', ...parsed, reason: detectReason(m?.[2]) } };
  }

  // Stock questions
  const query =
    t.match(/^how\s+(?:much|many)\s+(.+?)\s+(?:is|are)\s+(?:there\s+)?(?:available|left|remaining|in\s+stock|in\s+the\s+shop)$/) ??
    t.match(/^how\s+(?:much|many)\s+(.+?)\s+(?:do\s+(?:we|i)\s+have|have\s+(?:we|i)\s+got)(?:\s+(?:left|in\s+stock|available))?$/) ??
    t.match(/^(?:(?:what(?:'s|\s+is)|check|show(?:\s+me)?|tell\s+me)\s+(?:the\s+)?)?stock\s+(?:of|for)\s+(.+)$/) ??
    t.match(/^(?:(?:what(?:'s|\s+is)|check|show(?:\s+me)?)\s+(?:the\s+)?)?(.+?)\s+stock$/);
  if (query) return { ok: true, command: { action: 'STOCK_QUERY', productName: cleanName(query[1]) } };

  return fail(HELP);
}

/** Customer voice search just needs a search term, not a strict intent — strip common lead-in phrases. */
// Words people say around a product name, in English, Hindi and Marathi ("मला साखर दाखवा" → "साखर",
// "मुझे एक किलो चीनी चाहिए" → "चीनी"). Removed as whole words only, so they never cut into a product name.
const SEARCH_FILLERS = new Set(
  [
    // English
    'show', 'me', 'search', 'for', 'find', 'look', 'i', 'want', 'need', 'please', 'some', 'a', 'an', 'the', 'do', 'you', 'have', 'is', 'there', 'any', 'give',
    'kilo', 'kilos', 'kg', 'gram', 'grams', 'litre', 'liter', 'packet', 'one', 'two', 'half',
    // Hindi
    'मुझे', 'दिखाओ', 'दिखाइए', 'दिखाईये', 'दिखा', 'दो', 'दीजिए', 'दीजिये', 'चाहिए', 'चाहिये', 'क्या', 'है', 'हैं', 'का', 'की', 'के', 'कुछ', 'ज़रा', 'जरा',
    'ढूंढो', 'ढूँढो', 'खोजो', 'एक', 'आधा', 'किलो', 'ग्राम', 'लीटर', 'पैकेट', 'प्लीज़', 'प्लीज', 'भैया', 'भाई',
    // Marathi
    'मला', 'दाखवा', 'दाखव', 'दाखवाल', 'हवी', 'हवा', 'हवे', 'हवेत', 'पाहिजे', 'आहे', 'आहेत', 'द्या', 'दे', 'शोधा', 'थोडी', 'थोडा', 'थोडे', 'अर्धा', 'अर्धी', 'पाकीट', 'लिटर',
  ].map((w) => w.toLowerCase())
);

export function parseCustomerSearch(rawText: string): string {
  const text = rawText.trim().replace(/[.?!।,]+/g, ' ').trim();
  const kept = text.split(/\s+/).filter((w) => w && !SEARCH_FILLERS.has(w.toLowerCase()) && !/^\d+([.,]\d+)?$/.test(w));
  return kept.join(' ').trim() || text;
}
