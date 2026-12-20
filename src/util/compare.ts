/** Orders strings by UTF-16 code units, which gives the same result on every machine and locale. */
export function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}
