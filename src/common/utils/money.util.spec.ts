import { formatMinorUnits, minorUnitsToString } from './money.util';

describe('money.util', () => {
  it('serializes BigInt minor units to base-10 string without precision loss', () => {
    expect(minorUnitsToString(0n)).toBe('0');
    expect(minorUnitsToString(50000n)).toBe('50000');
    expect(minorUnitsToString(9007199254740993123n)).toBe('9007199254740993123');
  });

  it('formats positive, zero, and negative minor units without floats', () => {
    expect(formatMinorUnits(0n)).toBe('0.00');
    expect(formatMinorUnits(5n)).toBe('0.05');
    expect(formatMinorUnits(12550n)).toBe('125.50');
    expect(formatMinorUnits(-50000n)).toBe('-500.00');
    expect(formatMinorUnits(-7n)).toBe('-0.07');
  });
});
