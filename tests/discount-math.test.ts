import { allocateDiscount, chooseBillDiscount, percentDiscountUnits, requestedDiscountUnits } from '../src/modules/orders/billDiscount';

describe('percent discounts round half-up to the paisa', () => {
  it.each([
    [3333n, '5', 167n], // 33.33 x 5% = 1.6665 -> 1.67
    [10000n, '10', 1000n],
    [1n, '50', 1n], // 0.01 x 50% = 0.005 -> 0.01
    [999n, '0.01', 0n], // far too small to matter
    [12345n, '7.50', 926n], // 123.45 x 7.5% = 9.25875 -> 9.26
    [10000n, '100', 10000n],
    [10000n, '0', 0n],
  ])('net %s paise at %s%% -> %s paise', (net, pct, expected) => {
    expect(percentDiscountUnits(net, pct)).toBe(expected);
  });

  it('treats a flat amount as rupees, uncapped', () => {
    expect(requestedDiscountUnits(5000n, { type: 'FLAT', value: '12.50' })).toBe(1250n);
    expect(requestedDiscountUnits(5000n, { type: 'FLAT', value: '999' })).toBe(99900n);
  });
});

describe('the standing and the per-sale discount never stack: the bigger one wins', () => {
  it('standing wins when larger, and on a tie', () => {
    expect(chooseBillDiscount(10000n, 1000n, 500n)).toEqual({ units: 1000n, source: 'CUSTOMER' });
    expect(chooseBillDiscount(10000n, 500n, 500n)).toEqual({ units: 500n, source: 'CUSTOMER' });
  });
  it('the per-sale discount wins when larger', () => {
    expect(chooseBillDiscount(10000n, 500n, 1500n)).toEqual({ units: 1500n, source: 'COUNTER' });
  });
  it('is nothing when neither applies, and never exceeds the bill', () => {
    expect(chooseBillDiscount(10000n, 0n, 0n)).toEqual({ units: 0n, source: null });
    expect(chooseBillDiscount(10000n, 0n, 99999n)).toEqual({ units: 10000n, source: 'COUNTER' });
  });
});

describe('spreading a discount across lines', () => {
  it('splits in proportion and adds up exactly', () => {
    expect(allocateDiscount([3333n, 6667n], 1000n)).toEqual([333n, 667n]);
  });

  it('hands out leftover paise by largest remainder, earlier line first on ties', () => {
    // 100 paise over three equal lines: 33 each = 99, the leftover paisa goes to the first line
    expect(allocateDiscount([100n, 100n, 100n], 100n)).toEqual([34n, 33n, 33n]);
    // 2 paise over three equal lines
    expect(allocateDiscount([100n, 100n, 100n], 2n)).toEqual([1n, 1n, 0n]);
  });

  it('gives nothing to a free line and handles empty/zero cases', () => {
    expect(allocateDiscount([0n, 5000n], 500n)).toEqual([0n, 500n]);
    expect(allocateDiscount([5000n, 5000n], 0n)).toEqual([0n, 0n]);
    expect(allocateDiscount([0n, 0n], 100n)).toEqual([0n, 0n]);
    expect(allocateDiscount([], 100n)).toEqual([]);
  });

  it('always adds up to the discount and never exceeds a line (1,000 random bills)', () => {
    let seed = 12345n; // small deterministic generator so a failure is reproducible
    const next = (max: bigint) => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 62n);
      return seed % max;
    };
    for (let k = 0; k < 1000; k++) {
      const lines = Array.from({ length: Number(next(6n)) + 1 }, () => next(100000n));
      const net = lines.reduce((a, b) => a + b, 0n);
      if (net === 0n) continue;
      const total = next(net + 1n);
      const shares = allocateDiscount(lines, total);
      expect(shares.reduce((a, b) => a + b, 0n)).toBe(total);
      shares.forEach((s, i) => expect(s <= lines[i]).toBe(true));
    }
  });
});
