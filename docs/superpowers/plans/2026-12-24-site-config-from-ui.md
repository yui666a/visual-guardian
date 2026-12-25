# サイトの設定を画面から足す・直す・外す 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** エンジニアでない人が、画面から Basic 認証のサイトを含めてサイトを足し、最初の撮影と承認まで進められるようにする。撮影ジョブの隔離は今の強さのまま保つ。

**Architecture:** 撮影ジョブ・サービスアカウント・フォルダ・シークレットを、サイトではなく前もって作る「枠」（`s01`〜）の単位にする。サイトの設定は `slot` でどの枠を使うかを持つ。設定の正本は `config` バケットの設定の世代のままとし、世代に利用者が書いた形（`sources`）を足す。画面は新しい世代を作って `sites/active` を条件付きで切り替え、枠のシークレットに Basic 認証の値と `vg-origin` を書く。

**Tech Stack:** TypeScript（Node 24、`node:test`）、Hono、zod 4、`@praha/byethrow`、`@google-cloud/storage`・`@google-cloud/firestore`・`@google-cloud/secret-manager`、Terraform（google provider）、Cloud Workflows の YAML、bash（`scripts/deploy.sh`）

**Spec:** `docs/superpowers/specs/2026-12-24-site-config-from-ui-design.md`

## Global Constraints

- 依存の追加は `pnpm --filter @vg/<package> add -E <pkg>@<版>` で、公開から 1 週間以上たった版だけ。npm・npx は使わない。`@vg/web` に足す `@google-cloud/secret-manager` は、`@vg/capture` と同じ `8.0.0` にする。
- 予想される失敗は `@praha/byethrow` の Result で返す（`.claude/rules/kamae-result-library.md`）。
- 公開のリポジトリ: 運用する組織の名前・実在のサイト・GCP のプロジェクト ID を、コード・文書・テスト・コミットに書かない。例は `example.com` 系。
- パスワードは、画面の HTML・ログ・監査の行・Firestore・設定の世代のどれにも平文で残さない。
- vg-web に、IAM・サービスアカウント・Cloud Run のジョブを作る・変える権限を足さない。vg-web は利用者が入れた URL へ通信しない。
- 枠の名前は `^s[0-9]{2}$`。数は Terraform の変数 `capture_slots`（既定 10）。
- Basic 認証の枠のシークレットの名前は `vg-<枠>-prod-basic`。
- 外した枠を空きに戻すまでの待ちは 9 日（capture バケットの保存期間の 7 日に、削除の遅れと、外したときに動いていた撮影の分の 2 日を足す）。
- 世代は直近 20 個を残す。
- 撮影の順番の YAML（`infra/workflows/vg-run.yaml`）の入力の形は変えない。変えるのは撮影ジョブの名前の決め方だけ。
- コミットは日本語プレフィックス付きの conventional commits。`git commit` は単独の Bash 呼び出しにし、コマンドに `-n` という語を含めない。

## Review Focus

1. **2 人が同時にサイトを足す・直す**: 同じサイトなら、先に切り替えた人の変更が残り、後の人には「先に別の変更が入りました」が、送った内容と一緒に出る。画面を開いている間に入った変更も上書きしない。別のサイトなら、両方の変更が残る。テストは Task 7（`publishGeneration` の conflict）と Task 10。
2. **空き枠が無い・全て片付け待ち**: 足すボタンが止まり、エンジニアへの依頼の文が出る。固定の IP の枠しか空いていなくても割り当てない。テストは Task 9（`freeSlots` が空の一覧）と Task 10。
3. **撮影の途中でサイトを外す・直す**: 動いている run はその run の設定の写しで最後まで進む。外したサイトの枠は 9 日のあいだ空きにならない。テストは Task 9。
4. **Basic 認証のあるサイトの URL を直す**: origin が変わるときは、パスワードの入れ直しを求める。送り先は値と一緒に固定するので、入れ直さないと撮影ジョブは値を送らず、撮影の失敗になる。テストは Task 11。
5. **枠の準備が途中で失敗したサイト**: 撮影も見守りも始められず、やり直すと進める。テストは Task 11。
6. **移行の前の世代で画面を開く**: 見るだけになり、どの変更も断る。テストは Task 10。
7. **外したサイトと同じ id で足し直す**: 断られる。基準画像と記録がその id で残っているため。テストは Task 2（`retired` に `reason: "removed"` である id を `buildGeneration` が拒む）。
8. **足すボタンの二度押し・戻ってからの送り直し**: サイトも run も 1 つだけできる。テストは Task 10。
9. **Basic 認証のあるサイトを、パスワードに触れずに直す**: 認証の設定が残る。テストは Task 10（1 本目だけの期間を含む）。

---

## 段階と PR

| PR | Task | 動く環境への入り方 |
|---|---|---|
| 1. 枠への切り替え | 1〜8 | 一度のデプロイで枠に切り替える（Task 8 の移行の手順）。画面はまだ変わらない |
| 2. サイトの画面 | 9・9b・10・10b | 足す・直す・状態の変更・外す |
| 3. Basic 認証と片付け | 11〜12 | パスワードの入力、枠の準備、片付けの確認 |

---

### Task 1: サイトの設定に `slot` と `state` を足す

**Files:**
- Modify: `packages/shared/src/config.ts`（`siteSchema`、`isSecretFor`、`configHash`、`pages.sitemap`）
- Test: `packages/shared/test/config.test.ts`

**Interfaces:**
- Produces: `slotSchema = z.string().regex(/^s[0-9]{2}$/)`、`siteStateSchema = z.enum(["onboarding", "active", "paused"])`、`type SiteState`。`SiteConfig` に `slot: string` と `state: SiteState`（既定 `"active"`）が増える。`pages.sitemap` は `"auto"` を受け、`kind: wordpress` で省略したときの既定も `"auto"` にする。`configHash(site)` は `slot` と `state` を除いて計算する。

- [ ] **Step 1: 失敗するテストを書く**

```ts
test("シークレット名は、サイト id ではなく枠の名前で始める", () => {
  const ok = parseSite({ ...minimal, id: "shop", slot: "s03", environments: { prod: { baseUrl: "https://example.com", basicAuthSecret: "vg-s03-prod-basic" } } });
  assert.ok(Result.isSuccess(ok));
  const ng = parseSite({ ...minimal, id: "shop", slot: "s03", environments: { prod: { baseUrl: "https://example.com", basicAuthSecret: "vg-shop-prod-basic" } } });
  assert.ok(Result.isFailure(ng));
});
test("枠の名前は s と 2 桁の数", () => { for (const bad of ["s1", "s001", "S01", "slot1"]) assert.ok(Result.isFailure(parseSite({ ...minimal, slot: bad }))); });
test("state を書かなければ active", () => assert.equal(unwrap(parseSite(minimal)).state, "active"));
test("止めた・枠を移しただけでは configHash は変わらない", () => {
  const a = unwrap(parseSite({ ...minimal, slot: "s01" }));
  const b = unwrap(parseSite({ ...minimal, slot: "s02", state: "paused" }));
  assert.equal(configHash(a), configHash(b));
});
test("wordpress で sitemap を省くと auto", () => assert.equal(unwrap(parseSite({ ...minimal, pages: { include: ["/"] } })).pages.sitemap, "auto"));
```

`minimal` は既存のテストの最小のサイトに `slot: "s01"` を足したもの。

- [ ] **Step 2: 失敗を確かめる** — Run: `node --test packages/shared/test/config.test.ts` / Expected: 上の 5 件が FAIL

- [ ] **Step 3: 実装する** — `isSecretFor(name, slot, env)` は接頭辞を `vg-${slot}-${env}-` にする（`superRefine` の 2 か所の呼び出しと文言も枠に替える）。`"auto"` は origin の比較（`differsFrom`）から外す。撮影ジョブが探す順は `SITEMAP_CANDIDATES`（`/sitemap.xml`、`/sitemap_index.xml`、`/wp-sitemap.xml`）に置く（Task 4）。`slot` の無い設定に枠を割り当てる `assignSlot(source, slot)` を置く。シークレット名の `vg-<サイト id>-` を `vg-<枠>-` に替え（本番の Basic 認証は、今の名前によらず `vg-<枠>-prod-basic`）、`kind: wordpress` で省いた sitemap を `/wp-sitemap.xml` と書く。手元の YAML の読み込みもこれを通す。`configHash` は、シークレット名の枠もサイト id に読み替えて計算する。

- [ ] **Step 4: 通ることを確かめる** — Run: `node --test packages/shared/test/config.test.ts` / Expected: PASS

- [ ] **Step 5: コミット** — `feat: サイトの設定に、使う枠と見守りの状態を持たせる`

### Task 2: 世代に `sources` と `retired` を持たせ、作り方を 1 か所にする

**Files:**
- Create: `packages/shared/src/site-generation.ts`
- Test: `packages/shared/test/site-generation.test.ts`

**Interfaces:**
- Consumes: Task 1 の `siteSchema`・`slotSchema`。
- Produces:
  - `retiredSchema = z.strictObject({ siteId: idSchema, slot: slotSchema, reason: z.enum(["removed", "secrets_dropped"]), removedAt: z.iso.datetime(), cleanupRequired: z.boolean(), cleanedAt: z.iso.datetime().optional(), cleanedBy: z.string().optional() })`、`type Retired`
  - `generationSchema = z.object({ sources: z.array(z.unknown()), sites: z.array(siteSchema), mattermostUsers: z.record(z.string(), z.string()), retired: z.array(retiredSchema).default([]) })`、`type Generation`。`z.object` にするのは、世代の最上位の欄を知らない版でも読めるようにするため（サイトと `retired` の中の知らない欄は拒む。`slot` を知らない今の版は、新しい世代を読めない）。`sites` の id と枠の重複は、読むときにも拒む。
  - `buildGeneration(input: { sources: readonly unknown[]; mattermostUsers: MattermostUsers; retired: readonly Retired[]; slots: readonly string[] }): Result.Result<Generation, GenerationError>`。各 `source` を `siteSchema` で検査し、id と slot の重複、`slots` に無い枠、`retired` に `reason: "removed"` である id を拒む（`secrets_dropped` は、使い続けている枠でシークレットを減らした記録なので拒まない）。
  - `type GenerationError = { kind: "invalid_site"; index: number; issues } | { kind: "duplicate_id"; siteId } | { kind: "duplicate_slot"; slot } | { kind: "unknown_slot"; slot } | { kind: "retired_id"; siteId }`、`generationErrorText(e): string`

- [ ] **Step 1: 失敗するテストを書く** — `site-generation.test.ts` に次の名前で、それぞれ `Result.isFailure` と `error.kind` を確かめる: 「同じ id の 2 サイトを拒む」（`duplicate_id`）、「同じ枠の 2 サイトを拒む」（`duplicate_slot`）、「slots に無い枠を拒む」（`unknown_slot`、`slots: ["s01"]` に `slot: "s02"`）、「外した id で足し直すのを拒む」（`retired_id`）、「sources をそのまま残し、sites に既定値を埋める」（`sources[0]` が入力と `deepEqual`、`sites[0].threshold.pixelThreshold === 0.1`）。
- [ ] **Step 2: 失敗を確かめる** — Run: `node --test packages/shared/test/site-generation.test.ts` / Expected: FAIL（モジュールが無い）
- [ ] **Step 3: 実装する** — `site-generation.ts` に上の型と関数。`config.ts` の `SitesBundle`・`buildBundle`・`bundleErrorText` は、使っている `config build` を置き換える Task 8 で消す。
- [ ] **Step 4: 通ることを確かめる** — Run: `node --test packages/shared/test/site-generation.test.ts packages/shared/test/config.test.ts` / Expected: PASS
- [ ] **Step 5: コミット** — `feat: 設定の世代に、利用者が書いた形と外したサイトの記録を持たせる`

### Task 3: 撮影ジョブの名前・capture のフォルダを枠で決める

**Files:**
- Modify: `packages/shared/src/models.ts:278-280`（`captureConfigPath`・`captureOutDir`）、`packages/shared/src/store.ts`（`captureJobName` と 226・306・327・386・449 行の呼び出し、prepare が書く run の欄）、`packages/shared/src/runtime-env.ts`、`packages/capture/src/main.ts`（capture のモード）、`packages/capture/src/shoot.ts:860`、`packages/capture/src/ingest.ts:352`、`packages/capture/src/local-run.ts:104`
- Test: `packages/shared/test/models.test.ts`、`store-prepare.test.ts`、`store-cleanup.test.ts`、`runtime-env.test.ts`、`packages/capture/test/main.test.ts`、`ingest.test.ts`

**Interfaces:**
- Consumes: Task 1 の `SiteConfig.slot`。
- Produces:
  - `captureConfigPath(slot: string, runId: string): string` → `${slot}/in/runs/${runId}/config.json`
  - `captureOutDir(slot: string, siteId: string, runId: string, jobExecution: string, env: Env): string` → `${slot}/out/runs/${runId}/${jobExecution}/${shardId(siteId, env)}/`
  - `captureJobName(slot: string): string` → `vg-cap-${slot}`
  - run の文書に `slots: Record<siteId, slot>` を足し、prepare が設定の写しから書く。読む側は `slotOf(run, siteId): string`（`store.ts`。無ければ例外）を使う。
  - `TaskIdentity` の `siteId` を `slot` に替える（`VG_SLOT` を先に読み、無ければ `CLOUD_RUN_JOB` の `vg-cap-` の後ろ）。撮影ジョブは `config.json`（中の `site.id`）からサイト id を得る。

- [ ] **Step 1: 失敗するテストを書く** — `models.test.ts`「capture のパスは枠で始まり、シャードはサイト id で決まる」: `captureOutDir("s03", "shop", "r1", "x1", "prod") === "s03/out/runs/r1/x1/shop_prod/"`。`store-prepare.test.ts`「prepare は run に枠を書き、config.json を枠のフォルダに置く」: 書いた run の `slots` が `{ shop: "s03" }`、置いたパスが `s03/in/runs/<runId>/config.json`。`store-cleanup.test.ts`「後始末は枠の撮影ジョブを取り消す」: 取り消したジョブ名が `vg-cap-s03`。`runtime-env.test.ts`「CLOUD_RUN_JOB から枠を読む」: `taskIdentity({ CLOUD_RUN_JOB: "vg-cap-s03" }).slot === "s03"`。
- [ ] **Step 2: 失敗を確かめる** — Run: `node --test packages/shared/test/models.test.ts packages/shared/test/runtime-env.test.ts` / Expected: FAIL
- [ ] **Step 3: 実装する** — 上の署名に替え、全ての呼び出しを `slotOf(run, siteId)` か設定の `slot` に替える。`grep -rn "captureJobName\|captureOutDir\|captureConfigPath" packages` で残りが無いことを確かめる。
- [ ] **Step 4: 通ることを確かめる** — Run: `packages/shared/scripts/firestore-emulator.sh pnpm test` / Expected: 既知の不安定な #543 のほかは PASS
- [ ] **Step 5: コミット** — `refactor: 撮影ジョブと capture のフォルダを、サイトではなく枠で決める`

### Task 4: 見守りの対象を状態で決め、サイトマップを自動で探す

**Files:**
- Modify: `packages/shared/src/store.ts`（`resolveTargets`、完了確認の数えの 765 行付近、`repeatedFailures` の対象）、`packages/capture/src/shoot.ts`（サイトマップの取得）
- Test: `packages/shared/test/store-pure.test.ts`、`store-checkdaily.test.ts`、`packages/capture/test/shoot.test.ts`（無ければ sitemap の既存のテストのファイル）

**Interfaces:**
- Produces: `resolveTargets` は、`siteId` の無い daily で `state === "active"` のサイトだけを返す。`siteId` のある run は状態を問わない（最初の撮影と、止めている間の手の撮影のため）。完了確認（揃いの確認と 3 日続きの失敗）は `active` のサイトだけを数える。撮影ジョブは `pages.sitemap === "auto"` のとき `/sitemap.xml`、`/sitemap_index.xml`、`/wp-sitemap.xml` の順に試し、先に取れたものを使う。どれも取れなければ今と同じ `sitemap_failed`。

- [ ] **Step 1: 失敗するテストを書く** — 「毎日の見守りは active のサイトだけを撮る」（onboarding・paused・active の 3 サイトで `sites` が active の 1 件）、「サイトを指した run は onboarding でも撮る」、「完了確認は onboarding のサイトの失敗を数えない」、「auto は /sitemap.xml が 404 なら /wp-sitemap.xml を使う」。
- [ ] **Step 2: 失敗を確かめる** — Run: `node --test packages/shared/test/store-pure.test.ts` / Expected: FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — Task 3 の Step 4 と同じ
- [ ] **Step 5: コミット** — `feat: 毎朝の見守りは見守り中のサイトだけを撮り、サイトマップを自動で探す`

### Task 5: Workflows が枠の撮影ジョブを起動する

**Files:**
- Modify: `infra/workflows/vg-run.yaml`（`capture_site` の `job`、prepare の後に読む run の欄）
- Test: `scripts/test/vg-run.test.ts`

**Interfaces:**
- Consumes: Task 3 の run の `slots`。
- Produces: 起動するジョブは `jobs + "vg-cap-" + slot`。`slot` は run の文書の `slots.<siteId>` から読む（prepare の後に run を読む `fields` に `slots` を足す）。`capture_site` の params に `slot` を足す。

- [ ] **Step 1: 失敗するテストを書く** — 「撮影ジョブは run の slots から名前を作る」: YAML の `capture_site` の `job` の式が `"vg-cap-" + slot` を含み、`"vg-cap-" + siteId` を含まない。「prepare の後に読む欄に slots がある」。
- [ ] **Step 2〜4** — Run: `node --test scripts/test/vg-run.test.ts` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: コミット** — `refactor: Workflows が起動する撮影ジョブを、run に書いた枠で決める`

### Task 6: Terraform で枠を作る

**Files:**
- Modify: `infra/main.tf`（`local.sites`・`local.site_ids` を消し `local.slots` を作る）、`infra/iam.tf`、`infra/run.tf`、`infra/egress.tf`、`infra/variables.tf`、`infra/terraform.tfvars.example`
- Create: `infra/slots.tf`（枠のシークレット）
- Test: `scripts/test/infra.test.ts`、`scripts/test/deploy-firestore.test.ts`（`infra/main.tf` のサンプルの除外を確かめている）

**Interfaces:**
- Produces:
  - `variable "capture_slots"`（number、既定 10、1〜50。枠 1 つに条件付きの付与が 2 つ要り、1 つのポリシーに 100 個までが推奨のため）、`local.slots = toset([for i in range(1, var.capture_slots + 1) : format("s%02d", i)])`
  - 今 `local.site_ids` で作っている撮影ジョブ・サービスアカウント・managed folder とその付与・シークレットの条件付きの付与を、`local.slots` で作る。条件は `resource.name.startsWith("projects/<番号>/secrets/vg-<枠>-")`。
  - `google_secret_manager_secret.slot_basic`（枠ごと、`secret_id = "vg-${each.key}-prod-basic"`、`lifecycle { ignore_changes = [annotations] }`、版は作らない）
  - vg-web に、設定とシークレットを書く権限は付けない。権限は、使う画面と一緒に、設計 10 節の確認（`vg-pin`）を持つ版をデプロイした後に付ける（Task 10・11）
  - vg-ops と vg-web に環境変数 `VG_CAPTURE_SLOTS`（`join(",", sort(local.slots))`）
  - `static_egress_sites` を `static_egress_slots`（`slotSchema` の形の文字列の一覧）に替える。vg-web に `VG_STATIC_EGRESS_SLOTS` を渡す（自動の割り当てから外すため）

- [ ] **Step 1: 失敗するテストを書く** — `infra.test.ts`: 「撮影ジョブとサービスアカウントは local.slots で作る」（`local.site_ids` が `*.tf` に無い）、「枠の Basic 認証のシークレットは annotation の差を無視し、版を作らない」、「vg-web は、設定の世代を読むだけで、設定とサイトのシークレットを書く権限を持たない」、「config/sites を読まない」（`fileset(` と `yamldecode(` が `*.tf` に無い）。
- [ ] **Step 2〜4** — Run: `node --test scripts/test/infra.test.ts scripts/test/deploy-firestore.test.ts && terraform -chdir=infra fmt -check && terraform -chdir=infra init -backend=false && terraform -chdir=infra validate` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: コミット** — `feat: 撮影ジョブ・サービスアカウント・シークレットを、前もって作る枠の単位で用意する`

### Task 7: 設定の世代を読む・切り替える口を shared に 1 つ置く

**Files:**
- Modify: `packages/shared/src/blob.ts`、`blob-gcs.ts`、`blob-local.ts`（`replaceIf` を足す）
- Create: `packages/shared/src/config-store.ts`
- Modify: `packages/capture/src/main.ts:518-535`、`packages/web/src/data.ts:250-270`（重複している `loadActiveBundle` を `config-store.ts` に寄せる。#201）
- Test: `packages/shared/test/blob-contract.test.ts`、`packages/shared/test/config-store.test.ts`

**Interfaces:**
- Consumes: Task 2 の `generationSchema`・`buildGeneration`。
- Produces:
  - `BlobStore.replaceIf(path: string, bytes: Uint8Array, contentType: string, ifVersion: BlobVersion): Promise<"replaced" | "conflict">`。Cloud Storage は `ifGenerationMatch`、手元のフォルダは版の比較と rename。
  - `type ActiveGeneration = Readonly<{ name: string; activeVersion: BlobVersion; generation: Generation }>`
  - `readActiveGeneration(config: Pick<BlobStore, "read">): Promise<ActiveGeneration>`。移行の前の世代は `sites` と `mattermostUsers` だけで、`sources` も `slot` も無い。このときは `config migrate` と共有する `assignSlots(sites)`（id の順に `s01` から `assignSlot` を当てる）を `sites` に当て、その結果を `sources` と `sites` の両方にする。一部のサイトにだけ `slot` がある世代は拒む。この読み替えは移行の後に消す（コメントと PR の残す作業に書く）。
  - `publishGeneration(config: Pick<BlobStore, "createOnce" | "replaceIf">, base: ActiveGeneration, next: Generation): Promise<Result.Result<{ name: string }, "conflict">>`。新しい名前は UUID。世代を `createOnce` で置き、`sites/active` を `base.activeVersion` を条件に `replaceIf` で替える。

- [ ] **Step 1: 失敗するテストを書く** — `blob-contract.test.ts` に「replaceIf は版が違えば書かずに conflict」を Cloud Storage の偽物と手元の実装の両方に当てる。`config-store.test.ts`: 「publish は今の版のときだけ切り替える」「間に別の publish があれば conflict を返し、sites/active を変えない」「移行の前の世代（`sites` と `mattermostUsers` だけで、sources も slot も無い）は、`config migrate` と同じ枠の割り当てで読む」「一部のサイトにだけ slot がある世代を拒む」。
- [ ] **Step 2〜4** — Run: `node --test packages/shared/test/blob-contract.test.ts packages/shared/test/config-store.test.ts` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: コミット** — `feat: 設定の世代を、版を条件にして切り替える口を足す`

### Task 8: デプロイを YAML から外し、移行のコマンドを足す

**Files:**
- Modify: `scripts/deploy.sh`（設定の世代の作り方、撮影ジョブとサイトの差の確認、古い世代の削除）、`packages/capture/src/poc/cli.ts`（`config build` を `config rebuild`・`config migrate` に替える）、`packages/shared/src/config.ts`（`SitesBundle`・`buildBundle`・`bundleErrorText` を消す。`SitesBundle` を使う `store.ts`・`capture/src/main.ts` とテストは `Generation` に替える）
- Modify: `compose.yaml`（`config build` を `config migrate --slots s01,…` に替える）、`README.md`（`config build` の説明）、`infra/ci.tf`（`config build` を `config check` と対応表の有無の確認に替える）
- Modify: `docs/runbook.md`（4 章のデプロイ。6 章「サイトを追加する・削除する」は、画面が入るまでサイトを変えないと書き、画面の手順は PR 2 で書く。YAML を直して `--config-only` で反映するほかの手順（ignore・閾値・`keepAllImages`・`too_many_urls` など）も、`config/sites` で検索して全て同じに直し、シークレット名の `vg-<サイト id>-` は枠に替える。「枠に移す」の節を足す）、`docs/spec.md`（設定の正本と枠）、`docs/development.md`
- Test: `scripts/test/deploy-sh.test.ts`、`packages/capture/test/poc/cli.test.ts`、`packages/capture/test/poc/cli-config.test.ts`、`scripts/test/local-compose.test.ts`、`packages/shared/test/config.test.ts`、`scripts/test/infra.test.ts`（後の 4 つは `config build`・`buildBundle` を使っている）

**Interfaces:**
- Consumes: Task 2・7。
- Produces:
  - `pnpm vg config rebuild --active <path> --users config/mattermost-users.yaml --slots <csv> --out <path>`: 今の世代の `sources`・`retired` と手元の宛先の表から、`buildGeneration` で新しい世代を作る。今の世代は `sites` を検査せずに読む（作り直すものなので、サイトの欄を消す・改名する版で、古い `sites` のために止まらないようにする）。`sources` が無い世代（移行の前）では止まる。
  - `pnpm vg config migrate --sites config/sites --users config/mattermost-users.yaml --slots <csv> --out <path>`: 生の YAML に Task 7 の `assignSlots` を当て（省いた sitemap は `/wp-sitemap.xml` と書かれる）、サイト id の順に `s01` から枠に割り当て、`state: "active"` を足し、`basicAuthSecret` とロールの `secret` を `vg-<枠>-<env>-…` に書き替えた世代を作る（本番の Basic 認証は、今の名前によらず `vg-<枠>-prod-basic`）。サイトが 0 件のときと、宛先の表が無いときは止める（YAML を持たない端末から、全サイトの見守りを止めないため）。`example.yaml` は除く（含めると、移行の前の世代を読むときの割り当てと枠がずれる）。サイトと枠の対応（`static_egress_slots` に書くため）と、書き替えたシークレット名の対応（前 → 後）を標準出力に出す（デプロイ担当が作り直すため）。
  - `deploy.sh`: 世代は `config rebuild` で作る。今の世代に `sources` が無ければ（移行の前）、通常のデプロイは apply と疎通確認までを行い、世代の作成と切り替えを飛ばして、次に `--config-only --migrate` を実行するよう出す。世代があって `sources` が無いとき、`--infra-only` は止める（古いイメージに枠の Terraform が当たり、全ての撮影が失敗するため）。今の世代に `sources` があるときと、枠の撮影ジョブが 1 つも無いか、vg-ops に `VG_CAPTURE_SLOTS` が無いとき（枠のデプロイの前か、その apply の途中。古いイメージは `slot` のある世代を読めない）は、`--migrate` は止める。世代がまだ無い環境では、`--migrate` で最初の世代を作る。「今ある撮影ジョブのサイトと手元の config/sites の差」の確認を、「割り当て中の枠が `capture_slots` の外に出る plan を止める」に替える。古い世代は、`sites/active` が指すものを含めて新しい順に 20 個を残す。
- runbook の「枠に移す」の手順（1 回だけ）: (1) `config migrate` の出力のとおりに、`vg-<枠>-prod-basic` を除くシークレットを `vg-<枠>-` で作り直す（`vg-origin` の annotation も写す。`vg-<枠>-prod-basic` は (2) の Terraform が作るので、先に作ると apply が失敗する）。`static_egress_sites` を `static_egress_slots` に書き替える。(2) この PR をマージして通常のデプロイ。plan では、サイトごとの撮影ジョブ・サービスアカウントの削除と、枠の作成が出る。設定は切り替わらない。続けて、本番の Basic 認証の値（`{username, password, origin}`）と `vg-origin` を `vg-<枠>-prod-basic` に入れる（入れるまで、そのサイトの撮影は失敗する）。(3) `config migrate` の世代を置いて切り替える（`deploy.sh --config-only --migrate`）。(4) そのサイトを 1 つずつ撮り、通ることを確かめる。(5) 毎日の見守りが数日通ってから、`vg-<サイト id>-` のシークレットと、複製の `config/sites` のサイトの YAML を消す（ここから先は戻せない）。あわせて次を書く: 始める前に YAML と今の世代のサイトの一覧が同じことを確かめること、(1) を流す checkout（この PR を取り込むブランチ）と `--slots` の値、取り込む PR の `vg-ci` はトリガーが古い `config build` を呼ぶので失敗し、(2) の apply で直ること、apply が途中で失敗したら毎日の見守りの前に流し直すこと、戻し方（`sites/active` を戻すコマンド、main の revert、`static_egress_sites` の書き戻し、`vg-<枠>-prod-basic` は値ごと消えること）、移行の前に撮った「前」の扱い（リリース前チェックは組にできない。更新前後チェックは、本番の Basic 認証の名前が `vg-<サイト id>-prod-basic` でなかったサイトを除いて組にできるが、まだ更新していなければ撮り直す）。

- [ ] **Step 1: 失敗するテストを書く** — `cli.test.ts`: 「migrate は example.yaml を除き、id の順に枠を割り当て、シークレット名を枠に書き替え、対応を出す」「migrate はサイトが 0 件か宛先の表が無ければ止まる」「rebuild は sources の無い世代で止まる」。`deploy-sh.test.ts`: 「deploy.sh は `--migrate` のほかでは config/sites を読まない」「割り当て中の枠を消す plan で止まる」「sources の無い世代では、apply まで行い、世代を作らず切り替えない」「`--config-only --migrate` は移行の世代を置いて切り替える」「移行の後と、枠のデプロイの前の `--migrate` を止める」「移行の前の `--infra-only` を止める」。
- [ ] **Step 2〜4** — Run: `node --test packages/capture/test/poc/cli.test.ts packages/capture/test/poc/cli-config.test.ts scripts/test/deploy-sh.test.ts scripts/test/local-compose.test.ts scripts/test/infra.test.ts packages/shared/test/config.test.ts` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: コミット** — `feat: サイトの設定を YAML から作るのをやめ、枠への移行のコマンドを足す`

**PR 1 はここまで。** PR の本文の「GCP で確かめること」に、runbook の「枠に移す」の (2)〜(4) を書く。

### Task 9: 空き枠の選び方とサイトの編集（純粋な関数）

**Files:**
- Create: `packages/shared/src/site-edit.ts`
- Modify: `packages/shared/src/site-generation.ts`（`retired` の `reason`、`activated`、`beforeSlots`）、`packages/shared/src/config-store.ts`（`ActiveGeneration` に `beforeSlots`）、`packages/capture/src/poc/cli.ts`（`config rebuild`・`config migrate` が `activated` を引き継ぐ。`config rebuild --sources-from`）、`scripts/deploy.sh`（`--restore`）
- Test: `packages/shared/test/site-edit.test.ts`、`site-generation.test.ts`、`config-store.test.ts`、`packages/capture/test/poc/cli-config.test.ts`、`scripts/test/deploy-sh.test.ts`
- Docs: `docs/runbook.md`（「前の世代の設定に戻す」。「消えた設定を戻す」のうち、`sites/active` を前の世代に直接向ける手順は消し、指している世代のファイルを戻す場合だけを残す。この版の後にコードを前の版へ戻すと、`secrets_dropped` のある世代を読めないことも書く）

`packages/shared/src/config.ts` は変えない。

**Interfaces:**
- Consumes: Task 2 の `Generation`・`Retired`、Task 7 の `readActiveGeneration`。
- Produces（世代）:
  - `retiredSchema` の `reason` は `removed`（外した）と `secrets_dropped`（使い続けている枠で、デプロイ担当が作ったシークレットを設定から減らした）。
  - `generationSchema` に `activated: z.record(idSchema, z.iso.datetime()).default({})`。`buildGeneration` の入力にも足し、サイトの無くなった id は落とす。
  - `ActiveGeneration` に `beforeSlots: boolean`。移行の前の世代を読み替えたときだけ true。`parseGeneration` の戻り値の形は変えず、見分けは `isBeforeSlots(raw: unknown): boolean` に分ける。
- Produces（`site-edit.ts`。どれも入力を変えず、新しい値を返す）:
  - `siteIdFromUrl(url: string, taken: ReadonlySet<string>): string | undefined`: ホスト名から先頭の `www.` と末尾の公開サフィックス（最後の 1 区切り。その前が `co`・`ne`・`or`・`go`・`ac`・`com`・`gr`・`ed`・`lg` なら 2 区切り）を除き、残りの英小文字と数字だけをつなげて 20 文字に切る。`taken`（今のサイトと外した id）か `all` と重なれば、20 文字に収まるよう縮めて `2`・`3`… を足す。何も残らなければ undefined。例 `https://www.example-shop.co.jp/` → `exampleshop`。
  - `freeSlots(input: Readonly<{ slots: readonly string[]; staticEgressSlots: readonly string[]; generation: Pick<Generation, "sites" | "retired">; now: Date }>): readonly string[]`: 使っている枠、固定の IP の枠、`retired` のうち `removedAt` から 9 日たっていないものと `cleanupRequired && cleanedAt === undefined` のものを除き、番号順に返す。足すときは先頭を使い、件数は「空き枠」に出す。
  - `type EditResult = Readonly<{ sources: readonly unknown[]; retired: readonly Retired[]; activated: Readonly<Record<string, string>> }>`
  - `addSite(generation, source): EditResult`、`replaceSite(generation, siteId, source, now): EditResult`（本番の無いサイトに本番が増えるなら、`state` を `onboarding` にする）、`removeSite(generation, siteId, now): EditResult`、`setSiteState(generation, siteId, "active" | "paused", now): Result.Result<EditResult, "onboarding_cannot_pause">`。`setSiteState` で `active` にすると `activated[siteId]` を `now` にする。
  - `manualSecrets(source): readonly string[]`: デプロイ担当が片付けるシークレットの名前。ロールの `secret`（環境ごと）と、`prod` 以外の `basicAuthSecret`。Task 11 が入るまでは画面から値を無効にできないので、`prod` の `basicAuthSecret` も含める（Task 11 で外す）。
  - `cleanupRequired` は、**変更の前の設定**の `manualSecrets` が 1 つ以上なら true。直す保存で `manualSecrets` のどれかが無くなるときは、今の枠を `reason: "secrets_dropped"`・`cleanupRequired: true` で `retired` に足す（使っている間は割り当ての対象にならず、離れた後に効く）。
  - `recordStraySecrets(generation, stray: ReadonlySet<string>, now, by): readonly Retired[]`: サイトが離れた枠だけを対象に、`stray`（設定に無いシークレットが残る枠）にあれば `cleanupRequired: true` にして `cleanedAt` を外し、無ければ、`cleanupRequired` で `cleanedAt` の無い記録にだけ `cleanedAt`・`cleanedBy` を付ける（付け直すと、デプロイのたびに中身の違う世代が増える）。使用中の枠の記録は変えない。
  - `restoreSources(generation, old: Pick<Generation, "sources">, now): Result.Result<EditResult, RestoreError>`: サイトの id の一覧、`slot`、本番の `baseUrl`、本番の `basicAuthSecret` の有無のどれかが違えば断る。同じなら、`state` だけ今の値にした古い `source` で、サイトごとに `replaceSite` を当てる（減ったロールの片付けも記録される）。
  - `sourceHash(source: unknown): string`: `canonicalJson` の SHA-256。
  - フォームとの変換: `type SiteForm = Readonly<{ name: string; url: string; basicAuth: boolean; viewports: readonly string[]; details: string }>`。`formOf(source): SiteForm`（`details` は、上の欄の項目と画面が決める項目を除いた YAML）。`sourceOf(form, fixed: Readonly<{ id: string; dataClass: string; state: SiteState; slot: string }>, before: unknown | undefined): Result.Result<unknown, FormError>`。
    - `before`（今の `source`）で省いてある項目は、フォームの値が既定値と同じなら省いたままにする。`viewports` は、集合が同じなら今の並びのままにする。
    - 詳細に書いたら断るのは、`id`・`name`・`dataClass`・`viewports`・`state`・`slot`・`environments.prod.baseUrl`・`environments.prod.basicAuthSecret`。空の詳細は `{}` とみなす。`kind` を省くと `wordpress`。`url` は空でもよい（詳細に `environments.stg` があるとき）。`basicAuth` なら `basicAuthSecret` を `vg-<枠>-prod-basic` にする。YAML の読み書きは、`@vg/shared` に既にある `yaml` を使う。
    - `type FormError = { kind: "broken_yaml"; message } | { kind: "not_a_mapping" } | { kind: "field_in_details"; path: string } | { kind: "credentials_in_url"; path: string }`。最後は、詳細のどの文字列でも、ユーザー名かパスワードを含む URL なら返す（誤りの文に値は入れない）。
  - `privateHosts(site: SiteConfig): readonly string[]`: `baseUrl` と `apiOrigins` のうち、IP アドレス（v4・v6。`URL` の正規化の後で見る）、`localhost`、`.localhost`・`.internal`・`.local`・`.lan`・`.corp`・`.home.arpa` で終わる名前、ドットの無い名前（末尾のドットは除いて見る）を返す。画面は、1 つでもあれば 400 で断る。手元（`VG_PLATFORM=local`）では見ない。
- Produces（戻す手段）: `pnpm vg config rebuild --active <path> … --sources-from <path>` は `restoreSources` を通した世代を作る。`scripts/deploy.sh --config-only --restore <世代の名前>` は、`sites/<名前>.json` を取って渡すほかは `--config-only` と同じ（差の確認、ロック、generation を条件にした切り替え）。`--migrate` とは一緒に使えない。名前は `^[A-Za-z0-9_-]+$` だけを受ける。
- [ ] **Step 1: 失敗するテストを書く**
  - 枠: 「固定の IP の枠を自動で割り当てない（サイトが離れて 9 日たっていても）」「外して 9 日たたない枠を割り当てない」「片付けが要って済んでいない枠を割り当てない」「空きが無ければ空の一覧」
  - 編集: 「見守りを始めると日時が残り、外すと消える」「onboarding からは止められない」「本番の無い見守り中のサイトに本番を足すと、準備中に戻る」「先にロールを消して保存し、後で外しても、片付けるまで枠は空きにならない」「ロールのあったサイトを外すと cleanupRequired」「シークレットが残っている枠は、片付けが要るとして記録し直す」「使用中の枠の記録には、片付け済みの印を付けない」「2 回続けて当てても変わらない」
  - 戻す: 「state・retired・activated は今の値のまま、ほかは前の世代に戻る」「一覧・枠・本番の URL・Basic 認証の要否のどれかが違えば断る」「戻すとロールが減るなら、片付けを記録する」
  - フォーム: 「開いてそのまま送ると、sources は変わらない」（ロール・STG・ignore・Basic 認証のあるサイト、`viewports` を省いたサイト、`[mobile, desktop]` の順のサイトで `deepEqual`）「詳細に state・slot・名前を書くと断る」「空の詳細を受ける」「詳細の壊れた YAML と、一覧や文字だけの YAML を断る」「パスワードを含む URL を断り、文に値を出さない」
  - 宛先: 「IP アドレス（`0x7f.1` のような書き方と v6 を含む）・localhost・内部の名前を見つける」「公開の名前は見つけない」
  - id: 「www. と公開サフィックスと記号を除き 20 文字に切る」「使われている id には数字を足し、20 文字を超えない」「日本語のドメイン（punycode）でも英小文字と数字だけになる」
  - 世代: 「activated の無い世代を空として読む」「移行の前の世代だけ beforeSlots が true」「rebuild は activated を引き継ぐ」。`deploy-sh.test.ts`: 「--restore は前の世代の設定から新しい世代を作って切り替える」「--restore と --migrate を一緒に使うと止まる」
- [ ] **Step 2〜4** — Run: `node --test packages/shared/test/site-edit.test.ts packages/shared/test/site-generation.test.ts packages/shared/test/config-store.test.ts packages/capture/test/poc/cli-config.test.ts scripts/test/deploy-sh.test.ts` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: コミット** — `feat: 空き枠の選び方と、サイトの足す・直す・外す・前に戻すの計算を足す`

### Task 9b: 見守り・通知・サイトマップ・後始末を、状態と枠に合わせる

**Files:**
- Modify: `packages/shared/src/store.ts`（`missingDailySites`、`repeatedFailures`、`cancelCaptureJobs`、`notifiesChannel`）、`packages/shared/src/config.ts` の `SITEMAP_CANDIDATES` の 1 行だけ、`packages/capture/src/main.ts`（prepare の投稿、check-daily）、`packages/capture/src/notify.ts`（`siteSettings`）、`packages/capture/src/urls.ts`（自動の探し方）、`packages/web/src/app.ts`（`releaseSite` の `notify`）、`scripts/deploy.sh`・`scripts/deploy-firestore.ts`（枠を減らす plan の条件）
- Test: `packages/shared/test/store-checkdaily.test.ts`、`store-cleanup.test.ts`、`packages/capture/test/main.test.ts`、`notify.test.ts`、`urls.test.ts`、`scripts/test/deploy-sh.test.ts`、`deploy-firestore.test.ts`
- Docs: `docs/spec.md`（4.1 節の通知の例外、5.2 節の「サイトマップはリダイレクトを追わず、3xx は取得の失敗」に `auto` の例外、最初の撮影の手順の同じ記述、完了確認）、`docs/runbook.md`（同じ記述のある所）

**Interfaces:**
- Produces:
  - `notifiesChannel(site: Pick<SiteConfig, "notify" | "state">): boolean`（`notify && state === "active"`）。設定の写しから読む `notify.ts` の `siteSettings` と、prepare の拒否の投稿（`anyNotify`）、画面の `releaseSite` が使う。`state` の無い古い写しは `active` とみなす。
  - `missingDailySites(deps, bundle: Pick<Generation, "sites" | "activated">)`: その日の 3:00（JST）以後に見守りを始めたサイトを除く。`repeatedFailures` も同じ `bundle` を受け、`activated` より前に始めた run を数えない。
  - prepare: サイトを指定しない `daily` で見守り中のサイトが 1 つも無ければ、拒否の投稿を出さず、INFO のログ `daily_no_sites` だけを出す。`prepareOutcomes` の記録と Workflows の流れは変えない。
  - `cancelCaptureJobs`: run に記録済みの実行は、今と同じく引数によらず取り消す。一覧から拾う分は、実行の引数に runId があるものだけを取り消す。引数の読めない実行は取り消さず、`job_args_unreadable` を出す（`cancelDuplicates` と同じ）。作成の時刻で推し量らない。Cloud Run Admin API v2 の Execution は `template.containers[].args` を持ち、vg-ops の `run.executions.get`・`run.executions.list` で読める（https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.jobs.executions ）。起動のときに上書きした引数がそこに出ることは、v2 の `executions.list` の応答で 1 回確かめる（PR の「GCP で確かめること」）。
  - サイトマップの自動の探し方: 候補は `/sitemap.xml`、`/sitemap_index.xml`、`/wp-sitemap.xml` の順。候補が 3xx を返し、転送先が同じ origin なら、その転送先を読む（3 回まで）。別の origin への転送、転送の輪、404・410、一覧でない中身は、無いものとして次の候補へ進む。5xx・通信の失敗・途中で切れた一覧は、今と同じく失敗にし、別の一覧に替えない。どの候補にも無ければ、別の origin への転送があればその失敗を、無ければ 1 つ目の候補の失敗を返す。`auto` でない設定では、今と同じく転送を追わない。
  - `deploy-firestore.ts active-slots`: 動いている run の枠を 1 行ずつ出す。`deploy.sh` は、plan の後に残らない枠を、サイトの枠と同じく止める。`--force` でも止める。apply の直前に `sites/active` の generation を読み直し、`$active_generation` と違えば止める（plan の確認の後に画面が割り当てた枠を消さないため）。
- [ ] **Step 1: 失敗するテストを書く**
  - 「3:00 以後に見守りを始めたサイトは、その日の確認に入れない」「3:00 より前に始めたサイトは入れる」「見守りを始める前の失敗は、3 日続きに数えない」
  - 「見守り中のサイトが無い日は、投稿せずに終える」「サイトを指定した run の拒否は、今と同じに投稿する」
  - 「準備中と停止中のサイトの集計は、チャンネルに出さない」「準備中でも、撮影ジョブの失敗は出す」
  - 「後始末は、一覧から拾った引数の読めない実行を取り消さない」「run に記録した実行は、引数が読めなくても取り消す」「枠を引き継いだ別の run の実行を取り消さない」
  - 「/sitemap.xml から同じ origin の一覧への転送を追う」「別の origin への転送は追わず、次の候補を見る」「どこにも無ければ、別の origin への転送を理由に出す」「転送の輪で止まる」「/sitemap_index.xml だけにある一覧を見つける」「sitemap を書いたサイトでは転送を追わない」「転送先が 5xx なら別の候補に替えない」
  - 「動いている run の枠を消す plan で止まる」「plan の後に設定が変わっていれば apply しない」
- [ ] **Step 2〜4** — Run: `packages/shared/scripts/firestore-emulator.sh node --test packages/shared/test/store-checkdaily.test.ts packages/shared/test/store-cleanup.test.ts packages/capture/test/main.test.ts packages/capture/test/notify.test.ts packages/capture/test/urls.test.ts scripts/test/deploy-sh.test.ts scripts/test/deploy-firestore.test.ts` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: 実物で確かめる** — 手元に WordPress のコンテナを立て、プラグイン無し・SEO のプラグイン 2 種（Yoast SEO、Rank Math）のそれぞれで、`auto` が一覧を見つけることを確かめる。各候補が返す状態と転送先を PR の本文に書く。
- [ ] **Step 6: コミット** — `feat: 見守り・通知・サイトマップの探し方を、サイトの状態に合わせる`

### Task 10: サイトの画面（一覧・足す・直す・状態・外す）

**Files:**
- Create: `packages/web/src/sites.ts`（ルートの処理）、`packages/web/src/site-views.ts`（HTML）、`packages/shared/src/site-changes.ts`（監査の記録）
- Modify: `packages/web/src/app.ts`（ルートの登録、`AppDeps` に `sites: SitesPort` を足す、サイト設定の写しを切り替えの後に捨てる）、`packages/web/src/launch.ts`（`daily` の起動）、`packages/web/src/views.ts`（トップに「サイト」への移動と、準備中・停止中の表示。準備中のサイトの結果の画面からサイトの画面への案内）、`packages/web/src/static.ts`（CSS、送信の後のボタンの無効化の対象）、`packages/shared/src/approvals.ts`（監査ログの出し直しの対象）、`packages/shared/src/models.ts`（文書の型）、`compose.yaml`（枠の一覧 `VG_CAPTURE_SLOTS` を 1 か所で定義し、`config migrate --slots` でも使う）
- Modify: `infra/iam.tf`（vg-web の `config` の付与を条件付きの 3 つに替える。`resource.name.startsWith("projects/_/buckets/<bucket>/objects/sites/")` の `roles/storage.objectViewer` と `roles/storage.objectCreator`、`resource.name == "projects/_/buckets/<bucket>/objects/sites/active"` の `roles/storage.objectUser`）、`infra/audit.tf`（sink の `event` に `site_config_changed`）、`infra/monitoring.tf`（ログ一致のアラートに `site_needs_deployer`）
- Test: `packages/web/test/sites.test.ts`、`packages/web/test/views.test.ts`、`packages/web/test/e2e.test.ts`、`packages/web/test/launch.test.ts`、`packages/shared/test/site-changes.test.ts`、`scripts/test/infra.test.ts`、`scripts/test/local-compose.test.ts`
- Docs: `docs/runbook.md`（6 章「サイトを追加する・削除する」を画面の手順に替える。固定の IP の枠の足し方・外し方。アラートの表。「枠に移す」に、`capture_slots` を今のサイトの数より多めにすること）、`docs/spec.md`（画面、監査、権限、5.3 節の前提を保つ検査）、`docs/implementation-plan.md`（vg-web の権限の行）、`docs/development.md`（ファイルの表、手元での枠の指定、`vg` を起動し直すと画面で変えた設定が戻ること）

`packages/web/src/views.ts` の `UNCONFIRMED_TEXT` と `packages/shared/src/config.ts` は変えない。

**Interfaces:**
- Consumes: Task 7 の `readActiveGeneration`・`publishGeneration`、Task 9 の関数、`store.ts` の `readDeployLock`、既存の `launch.ts`。固定（設計 10 節）の `credentialUseHash(site, env)`・`isProdBasicSecret(name)`（`@vg/shared/config`）。
- Produces（ルート）:
  - `GET /sites`: サイトの一覧（名前・URL・状態・枠）と「空き枠 n / 全部」。空きが 0 のとき、足すボタンを出さず「エンジニアに枠の追加を頼んでください」。片付け待ちの枠も、離れたサイト・離れた日時・空きに戻る見込みの日・消すシークレットの接頭辞と一緒に出す。片付けの要る枠には「デプロイ担当がシークレットを消してデプロイした後に空きに戻ります」、固定の IP の枠には「デプロイ担当が `static_egress_slots` から外すまで使いません」と出し、空き枠の数に入れない。
  - `GET /sites/new`・`POST /sites/new`: 欄は設計 5 節のとおり。Basic 認証の欄は Task 11 で足す。保存は `state: "onboarding"`、`freeSlots` の先頭の枠。本番があれば続けて最初の撮影を起動し、その run の画面（`/runs/<runId>?exec=<実行 ID>`。準備が run を作る前でも「準備中」を出せる）へ移る。本番が無ければサイトの画面へ移る。起動だけが失敗したら、サイトの画面へ移って「足しました。最初の撮影を始められませんでした。「最初の撮影をする」を押してください」と出す。
    - フォームは、開いたときに作った `ui-<uuid>` のキーを持つ。形（`KEY_PATTERN`）が違えば 400。キーを `siteChanges` の文書 ID にする。検査より前にこの文書を読み、あれば保存しない。同時に届いた分は `create` の失敗で同じ扱いにする。記録が `applied` ならそのサイトの画面へ移し、ほかなら一覧へ移して「前の送信では足せていないか、処理の途中です。一覧に出なければ、足す画面を開き直してください」と出す。最初の撮影のキーは `ops-<同じ uuid>`。400 と 409 の後のフォームには新しいキーを入れる。
    - id が空で、本番の origin が同じサイトがあれば 400 で断り、そのサイトの画面へのリンクと「別のサイトとして足すなら、詳細にサイト id を書いてください」を出す。id を作れない URL（英数字が残らない）では、詳細に id を書くよう出す。
    - ログインのロールか、本番以外の Basic 認証（どちらもシークレット名に枠の名前が要る）が詳細にあれば 400 で断り、「足した後に、サイトの画面に出る枠の名前で書いてください」と出す。
  - `GET /sites/:siteId/settings`・`POST /sites/:siteId/settings`: サイトの画面。上に状態とボタン、下に設定のフォーム。`id`・`dataClass`・枠は文字で出すだけにする。Task 11 が入るまでは、Basic 認証の要否は今の `source` の値を引き継ぎ（フォームからは読まない）、Basic 認証のあるサイトの origin の変更を断る。
  - `POST /sites/:siteId/first-capture`: `onboarding` で本番のあるサイトだけ。入力は `{ kind: "daily", env: "prod", siteId, idempotencyKey, triggeredBy: "ops:<メール>" }`。キーは、画面を開いたときに作った `ops-<uuid>` をフォームに持たせる。run の URL は `opsRunId(siteId, key)` と `?exec=` で組む。
  - `POST /sites/:siteId/state`（`state=active|paused`）: `onboarding` から `paused` への変更は 409 で断る。本番の無いサイトでは、文言を「使い始める」「使用中（毎朝の撮影はありません）」にする。
  - `GET /sites/:siteId/remove`・`POST /sites/:siteId/remove`: 確認の画面を挟み、「戻せません」と、同じ id では足し直せないことを書く。
  - 直す・外す・状態の変更のフォームは、開いたときの `sourceHash` を持つ。
  - 変更の共通の手順（1 つの関数に置く）: 今の世代を直接読む（60 秒の写しは使わない）→ 移行の前の世代なら 409「移行が済むまで変更できません」→ デプロイのロックがあれば 409（持ち主と始めた時刻、長く続くときの連絡先）→ `sourceHash` が違えば 409（今の設定を開くリンクを置く）→ 検査に落ちたら 400（送った内容を入れたままのフォーム、先頭に誤りの要約、詳細の誤りなら詳細を開く）→ 差が無ければ世代を作らずに成功 → 記録を `unknown` で作る → `publishGeneration`。`conflict` なら最初からやり直し（3 回まで。足すときは枠と id が変わりうるので、同じ記録の `siteId`・`before`・`after` を今回の値に書き換える）、それでも合わなければ 409。記録を作った後に 400・409 で終えるときは `not_applied` を書く。409 は、どの理由でも、送った内容（パスワードを除く）を読むだけの形で一緒に出す。認証情報を含む URL の 400 では、その部分を消してから出し直す。例外なら、記録は `unknown` のまま 502「変更できたか確かめられませんでした。一覧を開き直して確かめてください」。
  - `mattermostUsers` は今の世代から写す。
  - 変更の後に、本番の Basic 認証のほかのシークレットを使う環境があり、その `credentialUseHash` が前と違うか前が無ければ、保存の後の画面に「デプロイ担当が確かめるまで、そのロールは撮れません」と出し、`site_needs_deployer`（`siteId`、`reason: "pin"`）を WARNING のログに出す。片付けの要る枠をサイトが離れたときも `reason: "cleanup"` で出す。
  - `configHash` が変わる保存と外す操作では、記録を作る前に、「後」と組にできるか撮影中で、比べ終えていない「前」を探す（`updatePairing`・`releasePairing`。失敗したシャードも判断の要る結果も無い「後」があれば、比べ終えたとする）。あれば 409 で、撮った人と日時の一覧と、承知したことを示すチェック（`dropBefores=yes`）を付けてフォームを出し直す。読めなければ 503 で何も変えない。
- Produces（監査）: Firestore の `siteChanges/{key}` に `{ auditId, auditPending: true, siteId, action: "add" | "edit" | "state" | "remove" | "basic_auth", by: { sub, email }, at, before?, after?, generation?, outcome: "unknown" | "applied" | "not_applied" }`。`before`・`after` は `sources` の JSON の文字列、`generation` は切り替えた世代の名前（`--restore` で指すため）。切り替えの前に `unknown` で作り（作れなければ変更を断る）、切り替えの後に `outcome` を書き、`event: "site_config_changed"` の 1 行を出して `auditPending` を外す。途中で落ちたものは、`resendAuditLogs` の対象に足して出し直す。
- [ ] **Step 1: 失敗するテストを書く** — `sites.test.ts`:
  - 足す: 「足すと onboarding で空き枠に載り、最初の撮影を起動する」「最初の撮影の入力は vg-run の検証を通る」（`validateRunInput` に当てる）「同じキーの 2 回目は、1 回目が済んだ後でも、検査に落ちずにそのサイトの画面へ移り、サイトも run も増やさない」「反映されなかったキーを送り直すと、足せていないと出す」「形の違うキーを断る」「別の人の追加と重なって枠が変わっても、監査の記録は実際の枠になる」「ロールと STG の Basic 認証は、足す画面では断る」「同じ URL のサイトがあれば、id を作らずに案内する」「起動に失敗しても、サイトの画面からやり直せる」「本番の無いサイトでは撮影を始めない」「空き枠が無ければ足すボタンを出さない」「片付けの要る枠は、デプロイの後に空きに戻ると出す」「内部の宛先を断る」
  - 直す: 「開いてそのまま保存すると、世代を作らない」「Basic 認証のあるサイトの名前を直しても、認証の設定が残る」（1 本目の画面の POST で）「id・dataClass・枠を送っても変わらない」「画面を開いた後に同じサイトの変更が入っていれば 409 で、送った内容が読める」「別のサイトの変更と重なっても、両方が残る」「詳細の YAML の誤りは 400 と項目の文」「対応表は変わらない」「固定の対象の項目を変えると、デプロイ担当の確認の案内とログを出す」
  - 状態・外す: 「onboarding のサイトは paused にできない」「外すと retired に載り、同じ id では足せない」
  - 断る条件: 「移行の前の世代では、どの変更も断る」「デプロイ中は 409 で、持ち主を出す」「監査の記録を書けなければ、設定を変えない」
  - `views.test.ts`: 「トップは、停止中と準備中のサイトをそう出す」。`site-changes.test.ts`: 「途中で落ちた変更の記録を、不明のまま出し直す」。`infra.test.ts`: 「vg-web は、config の世代を作れるが、書き換えられるのは sites/active だけ」「監査ログの sink に site_config_changed が入る」。`e2e.test.ts`: 「画面から足して最初の撮影の run の画面へ移る」「足すボタンの二度押しで 1 件だけ足す」。
- [ ] **Step 2〜4** — Run: `packages/shared/scripts/firestore-emulator.sh node --test packages/web/test/sites.test.ts packages/web/test/views.test.ts packages/web/test/e2e.test.ts packages/web/test/launch.test.ts packages/shared/test/site-changes.test.ts scripts/test/infra.test.ts scripts/test/local-compose.test.ts && terraform -chdir=infra fmt -check && terraform -chdir=infra validate` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: 画面を実物で確かめる** — 手元の compose（`docs/development.md`）で、撮る対象のサイトを足し、最初の撮影・一括承認・見守りを始める・止める・外すまでを通し、PC とスマホの幅の画面写しを撮る（リポジトリには入れない）。比較の画面と同じ部品と余白にそろえる。
- [ ] **Step 6: コミット** — `feat: サイトを画面から足す・直す・止める・外せるようにする`

### Task 10b: 固定の出口の枠は、許した origin だけを撮る

**Files:**
- Modify: `infra/variables.tf`・`infra/run.tf`・`infra/terraform.tfvars.example`、`packages/capture/src/main.ts`・`packages/capture/src/shoot.ts`、`packages/shared/src/site-edit.ts`、`packages/web/src/sites.ts`
- Test: `packages/capture/test/capture-job.test.ts`、`packages/web/test/sites.test.ts`、`scripts/test/infra.test.ts`
- Docs: `docs/runbook.md`（4 章「撮影ジョブの出口の IP を固定する」、6 章「追加する」、アラートの表）、`docs/spec.md` 7 章、`docs/implementation-plan.md` 4 章

**Interfaces:**
- `static_egress_slots` は `map(set(string))`（枠 → 撮ってよい origin）。origin の形と、1 つ以上あることを plan で確かめる。撮影ジョブには `VG_STATIC_EGRESS=1` と一緒に `VG_STATIC_EGRESS_ORIGINS`（カンマ区切り）を渡す。vg-web の `VG_STATIC_EGRESS_SLOTS` は枠の名前だけのまま。
- `runCaptureJob` の `egressOrigins` に `baseUrl` の origin が無ければ、出口の待ち・シークレットの読み取り・サイトマップの取得のどれよりも前に `egress_origin_mismatch` で失敗にする。`VG_STATIC_EGRESS=1` なのに一覧が渡らなければ、撮らない。
- 固定の IP の枠のサイトに、今までに無い origin を入れて保存したら、「デプロイ担当が新しい URL を許すまで、その URL は撮れません」と出し、`site_needs_deployer`（`reason: "egress"`）を WARNING のログに出す。

- [ ] **Step 1〜4** — Run: `node --test packages/capture/test/capture-job.test.ts packages/web/test/sites.test.ts scripts/test/infra.test.ts && terraform -chdir=infra fmt -check && terraform -chdir=infra validate` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: コミット** — `feat: 固定の出口の枠は、許した origin だけを撮る`

**PR 2 はここまで。**

### Task 11: Basic 認証のパスワードを画面から入れる

**Files:**
- Create: `packages/web/src/site-secrets.ts`
- Modify: `packages/shared/src/site-edit.ts`（`manualSecrets` から `prod` を外す）、`packages/web/src/sites.ts`・`site-views.ts`（パスワードの欄、準備のやり直し）、`packages/web/src/launch.ts`・`app.ts`（`Launcher` の戻り値を `Result.ResultAsync<string, "not_prepared">` にし、準備の確認で包む）、`packages/shared/src/models.ts`（`slotPreparations` の型）、`packages/web/package.json`（`@google-cloud/secret-manager` 8.0.0）
- Modify: `infra/iam.tf`（カスタムロール `vgWebSiteSecretWriter` と、`slot_basic` ごとの付与）
- Test: `packages/web/test/site-secrets.test.ts`、`sites.test.ts`、`packages/shared/test/site-edit.test.ts`、`scripts/test/infra.test.ts`
- Docs: `docs/runbook.md`（本番の Basic 認証とパスワードを替える節を画面の手順に）、`docs/spec.md`、`docs/implementation-plan.md`（vg-web の権限の行、`slotPreparations`）

**Interfaces:**
- Produces:
  - `vgWebSiteSecretWriter` の権限は `secretmanager.secrets.get`・`secretmanager.secrets.update`・`secretmanager.versions.add`・`secretmanager.versions.list`・`secretmanager.versions.disable` だけ（https://docs.cloud.google.com/secret-manager/docs/access-control ）。
  - `type SlotSecrets`（Secret Manager と手元のファイルの 2 つの実装を持つ口）: `setOrigin(name, origin | null)`（読んだ etag を付けて書き、合わなければ 1 回だけ読み直す）、`replaceValue(name, value)`（新しい版を足し、**それより前の**有効な版だけを無効にする）、`disableAll(name)`。手元の実装は `<VG_LOCAL_DIR>/secrets/<name>.json`（撮影の `fileSource` と同じ形）を書く。どちらを使うかは `openApp` が `config.kind` で決める。
  - 失敗は `type SecretWriteError = Readonly<{ kind: "secret_write_failed"; step: string; code?: number }>`。例外の文を持たせず、ログにも出さない。
  - 値を入れるときは、`vg-origin` を書いてから、`{username, password, origin}` で `replaceValue` する。annotation だけを書き直す関数は作らない。
  - `clearBasicAuth(secrets, slot)`: 全ての版を無効にし、`vg-origin` を消す。
  - `prepareSlot(deps, site, basic, by)`: `slotPreparations/<枠>` を `{ state: "pending", siteId }` にし（値を入れるときは、書けなければシークレットに触らずに失敗とする。使えなくする方は、残る値を減らす操作なので、書けなくても行う）、値があれば送り先と値を書き、無ければ `clearBasicAuth` を行い、最後に `{ state: "ready", siteId, preparedAt, origin?, by? }` の記録に替える。`origin` と `by` は、値を入れたときの送り先と人。`publishGeneration` が成功した後にだけ呼ぶ。
  - `slotPrepared(record, site): boolean`: `ready` で、`siteId` が一致し、`origin` が今の本番の Basic 認証の送り先（使わないサイトでは無し）と一致するか。
  - `deps.launch` は、`onboarding` のサイトで `slotPrepared` が false なら起動せずに `not_prepared` を返す。サイトの状態は、60 秒の写しではなく今の世代を直接読む。最初の撮影・更新前後チェック・リリース前チェックの 3 つとも、409「枠の準備が済んでいません。サイトの画面の「準備をやり直す」を押してください」とサイトの画面へのリンクを出す。`active`・`paused` のサイトでは確かめない（移行したサイトは記録を持たないため）。「見守りを始める」も同じ確認で断る。
  - `POST /sites/:siteId/prepare`: `onboarding` のサイトだけ。世代を変えずに `prepareSlot` をやり直す。Basic 認証を使うサイトでは、ユーザー名とパスワードが要る。`sourceHash` を確かめる（開いた後に URL が変わっていれば、別の送り先に値を結び付けないよう断る）。
  - 足す・設定の保存での扱い:

    | 操作 | シークレット |
    |---|---|
    | 足す | Basic 認証の有無によらず `prepareSlot`。その後に最初の撮影を起動する |
    | 直すで、パスワードがあるか、Basic 認証を外したか、本番が増えたか、使えなくする操作が前に途中で失敗している | `prepareSlot`（状態によらない。`onboarding` のほかでは、記録は「設定済み」の表示だけに使う） |
    | 外す | `clearBasicAuth`（失敗しても外すことは成功とし、画面とログに出す） |

    設定に差が無くパスワードだけを入れたときは、世代を作らずに書く。Basic 認証を新しく使う・origin が変わる保存でパスワードが無ければ 400。ユーザー名とパスワードの片方だけなら 400。シークレットの書き込みに失敗したら、設定は変わったことと、入れ直すまで撮影が失敗することを出す。パスワードを書いた後の画面（足した直後の run の画面への案内を含む）と、Basic 認証のあるサイトの画面には「入れた直後の撮影が Basic 認証で失敗したら、数分おいて撮り直してください」と出す。
  - パスワードを書く操作と、Basic 認証を外す操作と、本番の Basic 認証のあるサイトを外す操作は、設定の変更とは別の `siteChanges`（`action: "basic_auth"`）に残し、その成否を `outcome` にする。
  - 「設定済み（日時・誰が）」は `slotPreparations` の `preparedAt` と `by` から出す。無ければ（移行で手で入れた値）「設定済み」だけを出す。`pending` か送り先が違えば、入れられていないことを出す。
  - パスワードの欄は `autocomplete="new-password"`、ユーザー名は `autocomplete="off"`。空なら変えないと添える。
- [ ] **Step 1: 失敗するテストを書く** — 「足すと送り先と新しい版を書き、前の版を無効にする」「2 人が同時に入れ直しても、後から足した版は有効なまま」「URL の origin を変える保存は、パスワードが無ければ断り、あれば新しい origin と一緒に書く」（Review Focus 4）「設定を変えずにパスワードだけを入れ直せる」「ユーザー名だけ・パスワードだけを断る」「Basic 認証を外すと、版を全て無効にする」「外すと全ての版を無効にし、送り先を消す」「設定の切り替えに成功しなかった人は、シークレットに触らない」「準備が途中で失敗したサイトは、どの起動（最初の撮影・更新前後・リリース前）も見守りも始められず、やり直すと始められる」「一度準備の済んだサイトでも、入れ直しが途中で失敗すると、また止まる」「移行したサイトのパスワードを入れ直せる」「入れた直後の失敗は数分おいて撮り直すと出す」「Basic 認証の無いサイトも、足すと準備が済み、そのまま最初の撮影が始まる」「前のサイトの準備の記録では通らない」「準備の済んだ onboarding のサイトからロールを消しても、準備済みのまま」「1 本目の間に足した onboarding のサイトも、やり直しで進める」「画面を開いた後に URL が変わっていれば、準備のやり直しを断る」「本番の Basic 認証だけのサイトを外しても cleanupRequired にならない」「設定だけが変わりパスワードを書けなかったことが、監査の記録で分かる」「失敗の文・ログ・監査・Firestore・世代・画面の HTML のどれにもパスワードが出ない」（書き込みの偽物が、パスワードを含む例外を投げる）「手元で書いた値を、撮影の読み取りがそのまま読める」（`fileSource` に当てる）「vg-web は枠の本番の Basic 認証のシークレットにだけ書け、値は読めない」。
- [ ] **Step 2〜4** — Run: `packages/shared/scripts/firestore-emulator.sh node --test packages/web/test/site-secrets.test.ts packages/web/test/sites.test.ts packages/shared/test/site-edit.test.ts scripts/test/infra.test.ts && terraform -chdir=infra fmt -check && terraform -chdir=infra validate` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: コミット** — `feat: Basic 認証のパスワードを画面から入れ、枠のシークレットに送り先と一緒に書く`

### Task 12: 片付け待ちの枠を、シークレットの実物を確かめて空きに戻す

**Files:**
- Modify: `scripts/deploy.sh`（枠のシークレットの一覧）、`packages/capture/src/poc/cli.ts`（`config rebuild --secrets <一覧のファイル> --by <メール>`）
- Test: `scripts/test/deploy-sh.test.ts`、`packages/capture/test/poc/cli-config.test.ts`
- Docs: `docs/runbook.md`（サイトが離れた枠の片付け。消すシークレットの探し方、シークレットを消した後に `scripts/deploy.sh --config-only` を流すまで空きに戻らないこと。固定の IP の枠は、`static_egress_slots` からも外すまで戻らないこと。`vg-<枠>-prod-basic` は Terraform の管理なので消さず、無効にした版だけを消してよいこと。枠のシークレットを作ったのに使わなかったら、サイトを外す前に消すこと）

**Interfaces:**
- Consumes: Task 9 の `recordStraySecrets`。
- Produces: 通常と `--config-only` のデプロイは、世代を作り直す前に `gcloud secrets list` でシークレットの名前を一覧し、`--secrets` で渡す。`rebuild` は、`vg-<枠>-prod-basic` のほかが残る枠を見分ける。一覧に失敗したら止める（空とみなすと、残っているのに片付け済みになるため）。一覧を渡さなければ `rebuild` は記録を変えない。`rebuild` は `recordStraySecrets` を当て、片付け済みにする枠と、どのサイトの設定にも無い枠のシークレットの名前（使用中の枠と、一度も使っていない枠も含む）を出す。`deploy.sh` は、その名前を終わりにもう一度出す。設定に書かれないまま残ったシークレットは、画面からは分からず、枠が次のサイトに渡ると気づけないため。
- [ ] **Step 1: 失敗するテストを書く** — 「ロールのシークレットが残る枠は、片付け済みにならない」「消してからデプロイすると、片付け済みになり、9 日たっていれば空きに戻る」「使用中の枠のシークレットは、片付けの対象に出ない」「一覧に失敗したら止まる」。
- [ ] **Step 2〜4** — Run: `node --test scripts/test/deploy-sh.test.ts packages/capture/test/poc/cli-config.test.ts` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: コミット** — `feat: 離れた枠のシークレットが残っていないことをデプロイで確かめ、枠を空きに戻す`

**PR 3 はここまで。**
