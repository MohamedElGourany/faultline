import { expect, test } from "vitest";
import { findSpike } from "../src/process/spikes.ts";

/** Counts for the hours before hour 1000, the last one first. */
const history = (current: number, ...before: number[]): Map<number, number> => new Map([[1000, current], ...before.map((count, index): [number, number] => [999 - index, count])]);
const steady = (count: number, hours = 168): number[] => Array<number>(hours).fill(count);

test("three times the usual is a spike, and twenty events at least", () => {
  expect(findSpike(history(299, ...steady(100)), 1000, 0)).toBeUndefined();
  expect(findSpike(history(300, ...steady(100)), 1000, 0)).toEqual({ count: 300, usual: 100, limit: 300 });
  expect(findSpike(history(19, ...steady(0)), 1000, 0)).toBeUndefined();
  expect(findSpike(history(20, ...steady(0)), 1000, 0)).toEqual({ count: 20, usual: 0, limit: 20 });
});

test("a level that is high since yesterday is usual", () => {
  expect(findSpike(history(100, ...steady(50, 24), ...steady(1, 144)), 1000, 0)).toBeUndefined();
  expect(findSpike(history(100, ...steady(1, 24), ...steady(50, 144)), 1000, 0)).toBeUndefined();
});

test("a young issue has no usual hour", () => {
  expect(findSpike(history(1000), 1000, 977)).toBeUndefined();
  expect(findSpike(history(1000), 1000, 976)).toBeDefined();
});
