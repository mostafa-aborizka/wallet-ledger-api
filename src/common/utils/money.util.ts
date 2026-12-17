/**
 * Money helper utilities.
 * All amounts are stored as integer minor units (piasters: 100 EGP = 10000n).
 * Never use floating-point arithmetic for financial balances.
 */

export const MINOR_UNITS_PER_MAJOR = 100n;

/**
 * Serializes a BigInt minor-unit value to a base-10 string safe for JSON responses.
 */
export function minorUnitsToString(amount: bigint): string {
  return amount.toString();
}

/**
 * Formats integer minor units into a human-readable string (e.g. 12550n -> "125.50").
 * Uses pure BigInt division/modulo — zero float conversion.
 */
export function formatMinorUnits(amount: bigint): string {
  const isNegative = amount < 0n;
  const abs = isNegative ? -amount : amount;
  const major = abs / MINOR_UNITS_PER_MAJOR;
  const minor = (abs % MINOR_UNITS_PER_MAJOR).toString().padStart(2, '0');
  return `${isNegative ? '-' : ''}${major}.${minor}`;
}
