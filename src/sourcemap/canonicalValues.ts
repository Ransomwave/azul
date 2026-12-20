/** Encoded value types whose numbers are all 32-bit floats in Roblox. */
const FLOAT32_TYPES = new Set([
  "Float32",
  "Vector2",
  "Vector3",
  "CFrame",
  "Color3",
  "Rect",
  "Ray",
  "Region3",
  "NumberRange",
  "NumberSequence",
  "ColorSequence",
  "PhysicalProperties",
]);

/** Nine significant digits always identify a 32-bit float. */
const FLOAT32_MAX_SIGNIFICANT_DIGITS = 9;

/**
 * Returns the shortest decimal that reads back as the same 32-bit float,
 * e.g. `0.949999988079071` -> `0.95`.
 */
export function shortestFloat32(value: number): number {
  if (!Number.isFinite(value)) return value;
  const target = Math.fround(value);
  for (let digits = 1; digits <= FLOAT32_MAX_SIGNIFICANT_DIGITS; digits++) {
    const candidate = Number(value.toPrecision(digits));
    if (Math.fround(candidate) === target) return candidate;
  }
  return value;
}

function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value === null || typeof value !== "object") return value;
  const sortedEntries = Object.entries(value).sort(([left], [right]) =>
    compareCodePoints(left, right),
  );
  return Object.fromEntries(
    sortedEntries.map(([key, entry]) => [key, sortKeysDeep(entry)]),
  );
}

function roundAllFloats(payload: unknown): unknown {
  if (typeof payload === "number") return shortestFloat32(payload);
  if (Array.isArray(payload)) return payload.map(roundAllFloats);
  if (payload === null || typeof payload !== "object") return payload;
  return Object.fromEntries(
    Object.entries(payload).map(([key, entry]) => [key, roundAllFloats(entry)]),
  );
}

/** A UDim is `[scale, offset]`: only the scale is a float, the offset is an integer. */
function roundUDim(udim: unknown): unknown {
  if (!Array.isArray(udim) || typeof udim[0] !== "number") return udim;
  return [shortestFloat32(udim[0]), ...udim.slice(1)];
}

function roundPayload(typeName: string, payload: unknown): unknown {
  if (FLOAT32_TYPES.has(typeName)) return roundAllFloats(payload);
  if (typeName === "UDim") return roundUDim(payload);
  if (typeName === "UDim2" && Array.isArray(payload)) {
    return payload.map(roundUDim);
  }
  return payload;
}

/** Canonicalizes one encoded value, e.g. `{ "Float32": 0.949999988079071 }`. */
function canonicalizeEncodedValue(encoded: unknown): unknown {
  if (
    encoded === null ||
    typeof encoded !== "object" ||
    Array.isArray(encoded)
  ) {
    return encoded;
  }
  return Object.fromEntries(
    Object.entries(encoded).map(([typeName, payload]) => [
      typeName,
      sortKeysDeep(roundPayload(typeName, payload)),
    ]),
  );
}

/**
 * Puts packed properties or attributes in a canonical form so an unchanged place
 * packs to the same file: names and nested keys sorted, and 32-bit floats written
 * in their shortest form.
 */
export function canonicalizeEncodedValues(
  values: Record<string, unknown>,
): Record<string, unknown> {
  const sortedEntries = Object.entries(values).sort(([left], [right]) =>
    compareCodePoints(left, right),
  );
  return Object.fromEntries(
    sortedEntries.map(([name, encoded]) => [
      name,
      canonicalizeEncodedValue(encoded),
    ]),
  );
}
