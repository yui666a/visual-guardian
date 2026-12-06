import { Result } from "@praha/byethrow";
import { parseSite, type SiteInput } from "@vg/shared/config";
import type { ShootSite } from "../src/browser.ts";

export type TestSiteInput = Omit<SiteInput, "environments" | "dataClass"> & { baseUrl: string };

export function testSite({ baseUrl, ...rest }: TestSiteInput): ShootSite {
  const { environments: _, ...site } = Result.unwrap(parseSite({ dataClass: "public", ...rest, environments: { prod: { baseUrl } } }));
  return { ...site, baseUrl };
}
