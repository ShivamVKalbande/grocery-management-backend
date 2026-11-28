// Converts spoken English number words ("twenty five") to digits, so STT output
// like "add one kilogram" parses the same as "add 1 kilogram". Covers the range
// grocery quantities actually need (0-999). Hindi/Marathi number words are not
// covered yet — see the Phase 6 README section on extending this per language.

const ONES: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

/** Parses a leading number (digits or spoken words, optionally with a decimal) from the start of a string. */
export function parseLeadingNumber(input: string): { value: number; rest: string } | null {
  const trimmed = input.trim();

  const digitMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*(.*)$/);
  if (digitMatch) {
    return { value: Number(digitMatch[1]), rest: digitMatch[2] };
  }

  const words = trimmed.split(/\s+/);
  let total = 0;
  let consumed = 0;
  let matchedAny = false;

  for (let i = 0; i < words.length; i++) {
    const w = words[i].toLowerCase().replace(/[^a-z]/g, '');
    if (w === 'and') {
      consumed++;
      continue;
    }
    if (w === 'hundred' && total > 0) {
      total *= 100;
      consumed++;
      matchedAny = true;
      continue;
    }
    if (TENS[w] !== undefined) {
      total += TENS[w];
      consumed++;
      matchedAny = true;
      continue;
    }
    if (ONES[w] !== undefined) {
      total += ONES[w];
      consumed++;
      matchedAny = true;
      continue;
    }
    break;
  }

  if (!matchedAny) return null;
  return { value: total, rest: words.slice(consumed).join(' ') };
}

const UNIT_ALIASES: Record<string, string> = {
  // weight
  kg: 'KG', kgs: 'KG', kilo: 'KG', kilos: 'KG', kilogram: 'KG', kilograms: 'KG',
  g: 'GRAM', gm: 'GRAM', gms: 'GRAM', gram: 'GRAM', grams: 'GRAM',
  // volume
  l: 'LITER', ltr: 'LITER', ltrs: 'LITER', liter: 'LITER', liters: 'LITER', litre: 'LITER', litres: 'LITER',
  ml: 'ML', mls: 'ML', milliliter: 'ML', milliliters: 'ML', millilitre: 'ML', millilitres: 'ML',
  // counted things — a "packet" or a "bottle" is one item of the product
  piece: 'PIECE', pieces: 'PIECE', pc: 'PIECE', pcs: 'PIECE',
  packet: 'PIECE', packets: 'PIECE', pack: 'PIECE', packs: 'PIECE',
  box: 'PIECE', boxes: 'PIECE', bottle: 'PIECE', bottles: 'PIECE', bag: 'PIECE', bags: 'PIECE',
  unit: 'PIECE', units: 'PIECE', item: 'PIECE', items: 'PIECE',
};

/** Normalises a single spoken unit word ("kilos", "ltr", "packets") to KG/GRAM/LITER/ML/PIECE, or null. */
export function normalizeUnit(word: string): string | null {
  return UNIT_ALIASES[word.toLowerCase().replace(/[^a-z]/g, '')] ?? null;
}

/** Parses a leading unit word from the start of a string, if present. */
export function parseLeadingUnit(input: string): { unit: string; rest: string } | null {
  const trimmed = input.trim();
  const match = trimmed.match(/^([a-zA-Z]+)\s*(.*)$/);
  if (!match) return null;
  const unit = normalizeUnit(match[1]);
  if (!unit) return null;
  return { unit, rest: match[2] };
}
