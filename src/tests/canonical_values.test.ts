import test from "node:test";
import assert from "node:assert/strict";

import {
  canonicalizeEncodedValues,
  shortestFloat32,
} from "../sourcemap/canonicalValues.js";

test("shortestFloat32 writes 32-bit floats in their shortest form without changing them", () => {
  for (const [packed, expected] of [
    [0.949999988079071, 0.95],
    [196.1999969482422, 196.2],
    [0.0012000000569969416, 0.0012],
    [-2.5000076293945312, -2.5000076],
  ]) {
    const shortest = shortestFloat32(packed);
    assert.equal(shortest, expected);
    assert.equal(Math.fround(shortest), Math.fround(packed));
  }
});

test("canonicalizeEncodedValues sorts keys and rounds only 32-bit floats", () => {
  const canonical = canonicalizeEncodedValues({
    Transparency: { Float32: 0.30000001192092896 },
    MaterialColors: {
      MaterialColors: { Mud: [121, 112, 98], Asphalt: [80, 84, 84] },
    },
    Size: {
      UDim2: [
        [0.949999988079071, 16777217],
        [0.5, -3],
      ],
    },
    Latitude: { Float64: 41.733299255371094 },
  });

  assert.deepEqual(Object.keys(canonical), [
    "Latitude",
    "MaterialColors",
    "Size",
    "Transparency",
  ]);
  assert.deepEqual(
    Object.keys((canonical.MaterialColors as any).MaterialColors),
    ["Asphalt", "Mud"],
  );
  assert.deepEqual(canonical.Transparency, { Float32: 0.3 });
  assert.deepEqual(canonical.Size, {
    UDim2: [
      [0.95, 16777217],
      [0.5, -3],
    ],
  });
  assert.deepEqual(canonical.Latitude, { Float64: 41.733299255371094 });
});
