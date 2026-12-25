import { expect, test } from "vitest";
import { isAfter, parseVersion } from "../src/store/releases.ts";

const order = ["shop@1.0.0-alpha", "shop@1.0.0-alpha.1", "shop@1.0.0-alpha.beta", "shop@1.0.0-beta", "shop@1.0.0-beta.2", "shop@1.0.0-beta.11", "shop@1.0.0-rc.1", "shop@1.0.0", "shop@1.0.1+build5", "shop@1.2", "shop@1.10.0", "shop@2.0.0"];

test("versions follow semantic versioning, whenever they were first seen", () => {
  const releases = order.map((version, id) => ({ id, version, first_seen: -id }));
  for (const a of releases) for (const b of releases) expect(isAfter(a, b), `${a.version} after ${b.version}`).toBe(a.id > b.id);
});

test("everything else goes by time", () => {
  const release = (id: number, version: string, first_seen: number) => ({ id, version, first_seen });
  expect(isAfter(release(1, "9f1c2ab", 200), release(2, "0a77e01", 100))).toBe(true);
  expect(isAfter(release(1, "web@1.0.0", 200), release(2, "api@2.0.0", 100))).toBe(true);
  expect(isAfter(release(1, "2026-12-01", 100), release(2, "1.0.0", 200))).toBe(false);
});

test("reads version numbers", () => {
  expect(parseVersion("v1.4")).toEqual({ name: "", numbers: [1, 4], pre: [] });
  expect(parseVersion("@shop/web@1.4.0-rc.1")).toEqual({ name: "@shop/web", numbers: [1, 4, 0], pre: ["rc", "1"] });
  for (const text of ["7", "abc", "1.2.3.4.5", "2026-12-01"]) expect(parseVersion(text)).toBeUndefined();
});
