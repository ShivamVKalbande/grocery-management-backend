import { parseVendorCommand } from '../src/modules/voice/parser';
import { convertQuantity } from '../src/modules/voice/units';

const parsed = (text: string) => {
  const r = parseVendorCommand(text);
  if (!r.ok) throw new Error(`Expected "${text}" to parse, got: ${r.error}`);
  return r.command;
};

describe('the five phrasings from the original spec still work', () => {
  it.each([
    // The original spec phrasing had no purchase price; products now need one so profit can be worked out.
    ['Add Tata Salt, one kilogram, purchase price 24 rupees, selling price 30 rupees, stock 50.', { action: 'ADD_PRODUCT', name: 'Tata Salt', unit: 'KG', purchasePrice: '24', sellingPrice: '30', stock: '50' }],
    ['Add 20 kilograms sugar to stock.', { action: 'ADD_STOCK', productName: 'sugar', quantity: '20', unit: 'KG' }],
    ['Remove 500 grams sugar because it is damaged.', { action: 'REMOVE_STOCK', productName: 'sugar', quantity: '500', unit: 'GRAM', reason: 'DAMAGE' }],
    ['How much sugar is available?', { action: 'STOCK_QUERY', productName: 'sugar' }],
    ['Change sugar price to 52 rupees.', { action: 'PRICE_UPDATE', productName: 'sugar', newPrice: '52' }],
  ])('%s', (text, expected) => expect(parsed(text)).toEqual(expected));
});

describe('natural variations people actually say or type', () => {
  it.each([
    // price changes: "rupees" is optional, several verbs, currency symbols
    ['Change sugar price to 52', { action: 'PRICE_UPDATE', productName: 'sugar', newPrice: '52' }],
    ['Change sugar price to ₹52', { action: 'PRICE_UPDATE', productName: 'sugar', newPrice: '52' }],
    ['Set the price of sugar to Rs. 52.50', { action: 'PRICE_UPDATE', productName: 'sugar', newPrice: '52.50' }],
    ['Update sugar price to fifty two rupees', { action: 'PRICE_UPDATE', productName: 'sugar', newPrice: '52' }],
    // adding stock
    ['Add 20 kg of sugar to stock', { action: 'ADD_STOCK', productName: 'sugar', quantity: '20', unit: 'KG' }],
    ['Add 20 kg sugar', { action: 'ADD_STOCK', productName: 'sugar', quantity: '20', unit: 'KG' }],
    ['Add sugar 20 kg to stock', { action: 'ADD_STOCK', productName: 'sugar', quantity: '20', unit: 'KG' }],
    ['Add 20 kilograms sugar to the stock', { action: 'ADD_STOCK', productName: 'sugar', quantity: '20', unit: 'KG' }],
    ['add 20 kilograms sugar in stock', { action: 'ADD_STOCK', productName: 'sugar', quantity: '20', unit: 'KG' }],
    ['Please add twenty five kilos of sugar to stock', { action: 'ADD_STOCK', productName: 'sugar', quantity: '25', unit: 'KG' }],
    ['Add 3 packets biscuit to stock', { action: 'ADD_STOCK', productName: 'biscuit', quantity: '3', unit: 'PIECE' }],
    ['Increase sugar stock by 20', { action: 'ADD_STOCK', productName: 'sugar', quantity: '20' }],
    // removing stock
    ['Remove 2 kg rice because it expired', { action: 'REMOVE_STOCK', productName: 'rice', quantity: '2', unit: 'KG', reason: 'EXPIRY' }],
    ['Remove 2 kg rice as damaged', { action: 'REMOVE_STOCK', productName: 'rice', quantity: '2', unit: 'KG', reason: 'DAMAGE' }],
    ['Remove 2 kg rice from stock', { action: 'REMOVE_STOCK', productName: 'rice', quantity: '2', unit: 'KG', reason: 'MANUAL_REMOVE' }],
    ['Reduce rice stock by 2 kg', { action: 'REMOVE_STOCK', productName: 'rice', quantity: '2', unit: 'KG', reason: 'MANUAL_REMOVE' }],
    // asking about stock
    ['How much sugar do we have?', { action: 'STOCK_QUERY', productName: 'sugar' }],
    ['How much sugar is in stock?', { action: 'STOCK_QUERY', productName: 'sugar' }],
    ['Sugar stock', { action: 'STOCK_QUERY', productName: 'sugar' }],
    ['What is the stock of sugar?', { action: 'STOCK_QUERY', productName: 'sugar' }],
    // new products
    ['Add Tata Salt, 1 kg, selling price 30, cost price 24, stock 50', { action: 'ADD_PRODUCT', name: 'Tata Salt', unit: 'KG', purchasePrice: '24', sellingPrice: '30', stock: '50' }],
    ['Add Maggi, 1 piece, purchase price 11, price 14 rupees, stock 100', { action: 'ADD_PRODUCT', name: 'Maggi', unit: 'PIECE', purchasePrice: '11', sellingPrice: '14', stock: '100' }],
  ])('%s', (text, expected) => expect(parsed(text)).toEqual(expected));
});

describe('things it must not guess at', () => {
  it.each(['', 'hello', 'do something vague', 'add sugar', 'remove sugar', 'change sugar price to lots', 'Add Tata Salt, one kilogram'])(
    'rejects "%s" with an explanation',
    (text) => {
      const r = parseVendorCommand(text);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.length).toBeGreaterThan(20);
    }
  );

  it('never turns filler words into part of the product name', () => {
    expect((parsed('Add 20 kg of sugar to stock') as { productName: string }).productName).toBe('sugar');
  });
});

describe('the purchase price can be left out when speaking', () => {
  it('parses without it (the owner/manager are then asked for it; staff leave it to the owner)', () => {
    const r = parseVendorCommand('Add Tata Salt, one kilogram, selling price 30 rupees, stock 50');
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.command as { purchasePrice: string | null }).purchasePrice).toBeNull();
  });
});

describe('unit conversion is exact and refuses what it cannot convert', () => {
  it.each([
    ['500', 'GRAM', 'KG', '0.500'],
    ['1', 'GRAM', 'KG', '0.001'],
    ['2', 'KG', 'GRAM', '2000.000'],
    ['250', 'ML', 'LITER', '0.250'],
    ['1.5', 'LITER', 'ML', '1500.000'],
    ['20', 'KG', 'KG', '20'],
    ['20', undefined, 'KG', '20'],
  ])('%s %s -> %s = %s', (q, from, to, expected) => expect(convertQuantity(q, from, to)).toBe(expected));

  it('rejects mixing families, e.g. packets of something sold by weight', () => {
    expect(() => convertQuantity('2', 'PIECE', 'KG')).toThrow(/counted in kilograms/);
    expect(() => convertQuantity('2', 'KG', 'LITER')).toThrow(/counted in litres/);
  });

  it('rejects an amount too small to record at 3 decimal places instead of silently rounding it', () => {
    expect(() => convertQuantity('0.5', 'GRAM', 'KG')).toThrow(/too precise/);
  });
});
