import { Result } from "@praha/byethrow";
import type { SiteConfig } from "@vg/shared/config";
import type { ShootSite } from "../browser.ts";

export type NoProd = Readonly<{ kind: "no_prod"; id: string }>;

/** POC が撮るのは本番だけ。基準画像をサイトごとに 1 組しか持たず、環境で分けていないため。 */
export function pocSite(site: SiteConfig): Result.Result<ShootSite, NoProd> {
  const prod = site.environments.prod;
  if (!prod) return Result.fail({ kind: "no_prod", id: site.id });
  const { environments: _, ...rest } = site;
  return Result.succeed({ ...rest, baseUrl: prod.baseUrl });
}

export const noProdText = (e: NoProd): string => `${e.id} の設定に environments.prod がありません。POC は本番だけを撮ります`;
