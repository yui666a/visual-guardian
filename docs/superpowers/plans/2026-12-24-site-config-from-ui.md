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
- 外した枠を空きに戻すまでの待ちは、capture バケットの保存期間と同じ 7 日。
- 世代は直近 20 個を残す。
- 撮影の順番の YAML（`infra/workflows/vg-run.yaml`）の入力の形は変えない。変えるのは撮影ジョブの名前の決め方だけ。
- コミットは日本語プレフィックス付きの conventional commits。`git commit` は単独の Bash 呼び出しにし、コマンドに `-n` という語を含めない。

## Review Focus

1. **2 人が同時にサイトを足す・直す**: 先に切り替えた人の変更が残り、後の人には「先に別の変更が入りました」が出て、後の人の変更は黙って失われない。テストは Task 7（`publishGeneration` の conflict）と Task 10（画面の 409 の文）。
2. **空き枠が無い・全て片付け待ち**: 足すボタンが止まり、エンジニアへの依頼の文が出る。固定の IP の枠しか空いていなくても割り当てない。テストは Task 9（`freeSlot` が undefined）と Task 10。
3. **撮影の途中でサイトを外す・直す**: 動いている run はその run の設定の写しで最後まで進み、外したサイトの枠は run が終わるまで空きにならない。テストは Task 9（`freeSlot` が active なロックのある枠を返さない）。
4. **Basic 認証のあるサイトの URL を直す**: origin が変わるときは、パスワードの入れ直しを求める。送り先は値と一緒に固定するので、入れ直さないと撮影ジョブは値を送らず、撮影の失敗になる。テストは Task 11。
5. **外したサイトと同じ id で足し直す**: 断られる。基準画像と記録がその id で残っているため。テストは Task 2（`retired` に `reason: "removed"` である id を `buildGeneration` が拒む）。

---

## 段階と PR

| PR | Task | 動く環境への入り方 |
|---|---|---|
| 1. 枠への切り替え | 1〜8 | 一度のデプロイで枠に切り替える（Task 8 の移行の手順）。画面はまだ変わらない |
| 2. サイトの画面 | 9〜10 | 足す・直す・状態の変更・外す |
| 3. Basic 認証と片付け | 11〜12 | パスワードの入力、片付け待ちの解除 |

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

- [ ] **Step 3: 実装する** — `isSecretFor(name, slot, env)` は接頭辞を `vg-${slot}-${env}-` にする（`superRefine` の 2 か所の呼び出しと文言も枠に替える）。`"auto"` は origin の比較（`differsFrom`）から外す。撮影ジョブが探す順は `SITEMAP_CANDIDATES`（`/sitemap.xml`、`/wp-sitemap.xml`）に置く（Task 4）。`slot` の無い設定に枠を割り当てる `assignSlot(source, slot)` を置く。シークレット名の `vg-<サイト id>-` を `vg-<枠>-` に替え（本番の Basic 認証は、今の名前によらず `vg-<枠>-prod-basic`）、`kind: wordpress` で省いた sitemap を `/wp-sitemap.xml` と書く。手元の YAML の読み込みもこれを通す。`configHash` は、シークレット名の枠もサイト id に読み替えて計算する。

- [ ] **Step 4: 通ることを確かめる** — Run: `node --test packages/shared/test/config.test.ts` / Expected: PASS

- [ ] **Step 5: コミット** — `feat: サイトの設定に、使う枠と見守りの状態を持たせる`

### Task 2: 世代に `sources` と `retired` を持たせ、作り方を 1 か所にする

**Files:**
- Create: `packages/shared/src/site-generation.ts`
- Test: `packages/shared/test/site-generation.test.ts`

**Interfaces:**
- Consumes: Task 1 の `siteSchema`・`slotSchema`。
- Produces:
  - `retiredSchema = z.strictObject({ siteId: idSchema, slot: slotSchema, reason: z.enum(["removed", "moved"]), removedAt: z.iso.datetime(), cleanupRequired: z.boolean(), cleanedAt: z.iso.datetime().optional(), cleanedBy: z.string().optional() })`、`type Retired`
  - `generationSchema = z.object({ sources: z.array(z.unknown()), sites: z.array(siteSchema), mattermostUsers: z.record(z.string(), z.string()), retired: z.array(retiredSchema).default([]) })`、`type Generation`。`z.object` にするのは、世代の最上位の欄を知らない版でも読めるようにするため（サイトと `retired` の中の知らない欄は拒む。`slot` を知らない今の版は、新しい世代を読めない）。`sites` の id と枠の重複は、読むときにも拒む。
  - `buildGeneration(input: { sources: readonly unknown[]; mattermostUsers: MattermostUsers; retired: readonly Retired[]; slots: readonly string[] }): Result.Result<Generation, GenerationError>`。各 `source` を `siteSchema` で検査し、id と slot の重複、`slots` に無い枠、`retired` に `reason: "removed"` である id を拒む（`moved` は、枠を移した元の枠の片付け待ちなので拒まない）。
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
- Produces: `resolveTargets` は、`siteId` の無い daily で `state === "active"` のサイトだけを返す。`siteId` のある run は状態を問わない（最初の撮影と、止めている間の手の撮影のため）。完了確認（揃いの確認と 3 日続きの失敗）は `active` のサイトだけを数える。撮影ジョブは `pages.sitemap === "auto"` のとき `/sitemap.xml`、`/wp-sitemap.xml` の順に試し、先に取れたものを使う。両方取れなければ今と同じ `sitemap_failed`。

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
  - vg-web に、設定とシークレットを書く権限（次の 2 つ）は付けない。権限は、使う画面と一緒に、設計 10 節の確認（`vg-pin`）を持つ版をデプロイした後に付ける
    - カスタムロール `vgWebSiteSecretWriter`（`secretmanager.secrets.get`・`secretmanager.secrets.update`・`secretmanager.versions.add`・`secretmanager.versions.list`・`secretmanager.versions.disable`。権限の名前は公式の一覧で確かめる）を、vg-web に `slot_basic` ごとに付ける
    - vg-web の `config` バケットの付与を `objectViewer` から、`sites/` の下に限った `roles/storage.objectUser` に替える（IAM Conditions の `resource.name.startsWith("projects/_/buckets/<bucket>/objects/sites/")`）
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
- Test: `packages/shared/test/site-edit.test.ts`

**Interfaces:**
- Consumes: Task 2 の `Generation`・`Retired`。
- Produces:
  - `siteIdFromUrl(url: string): string`（ホスト名から `www.` と TLD 以外の記号を除いた英小文字と数字。20 文字まで。例 `https://www.example-shop.co.jp/` → `exampleshop`）
  - `freeSlot(input: { slots: readonly string[]; staticEgressSlots: readonly string[]; generation: Generation; lockedSiteIds: ReadonlySet<string>; now: Date }): string | undefined`。使われている枠、固定の IP の枠、`retired` のうち `removedAt` から 7 日たっていないもの・`cleanupRequired && cleanedAt === undefined` のもの・`lockedSiteIds` にあるサイトの枠を除き、番号の小さい順の 1 つ目。
  - `addSiteSource(generation: Generation, source: SiteInput): readonly unknown[]`、`replaceSiteSource(generation, siteId, source, now: Date): { sources; retired }`（`slot` が変わったら、元の枠を `reason: "moved"` で `retired` に足し、サイトの `state` を `onboarding` にする）、`removeSite(generation, siteId, now: Date, by: string): { sources; retired }`（`cleanupRequired` は下の規則）、`setSiteState(generation, siteId, state)`、`markCleaned(generation, slot, now, by)`
  - `manualSecrets(source): readonly string[]`: デプロイ担当が片付けるシークレットの名前。ロールの `secret`（環境ごと）と、`prod` 以外の `basicAuthSecret`。Task 11 が入るまでは画面から値を無効にできないので、`prod` の `basicAuthSecret` も含める（Task 11 で外す）。
  - `cleanupRequired` は、**変更の前の設定**の `manualSecrets` が 1 つ以上なら true。外すとき・枠を移すときで同じ。枠を変えない保存で `manualSecrets` のどれかが無くなるときも、今の枠を `reason: "moved"`・`cleanupRequired: true` で `retired` に足す（使っている間は割り当ての対象にならず、離れた後に効く）。
  - `markCleaned` は、サイトが離れた枠にだけ使え、その枠の記録の全てに印を付ける。
- [ ] **Step 1: 失敗するテストを書く** — 「枠を移すと、元の枠が moved で retired に載り、サイトは onboarding になる」「使用中の枠には markCleaned を使えない」「markCleaned はその枠の記録の全てに印を付ける」「ロールを消しながら枠を移しても cleanupRequired」「先にロールを消して保存し、後で外しても、片付けるまで枠は空きにならない」「固定の IP の枠を割り当てない」「外して 7 日たたない枠を割り当てない」「片付けが要って済んでいない枠を割り当てない」「ロックのあるサイトの枠を割り当てない」「空きが無ければ undefined」「ロールのあったサイトを外すと cleanupRequired」「siteIdFromUrl は www. と記号を除き 20 文字に切る」。
- [ ] **Step 2〜4** — Run: `node --test packages/shared/test/site-edit.test.ts` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: コミット** — `feat: 空き枠の選び方と、サイトの足す・直す・外すの計算を足す`

### Task 10: サイトの画面（一覧・足す・直す・状態・外す）

**Files:**
- Create: `packages/web/src/sites.ts`（ルートの処理）、`packages/web/src/site-views.ts`（HTML）
- Modify: `packages/web/src/app.ts`（ルートの登録、`AppDeps` に `config: BlobStore`・`slots`・`staticEgressSlots`・`audit` を足す）、`packages/web/src/views.ts`（トップに「サイト」への移動）、`packages/web/src/static.ts`（CSS）
- Test: `packages/web/test/sites.test.ts`、`packages/web/test/app.test.ts`（e2e の通し）

**Interfaces:**
- Consumes: Task 7 の `readActiveGeneration`・`publishGeneration`、Task 9 の関数、既存の `launch.ts`（最初の撮影の起動）、デプロイのロックの読み取り（`store.ts` の `DEPLOY_LOCK_PATH`）。
- Produces（ルート）:
  - `GET /sites`: サイトの一覧（名前・URL・状態・枠）と「空き枠 n / 全部」。空きが 0 のとき、足すボタンを出さず「エンジニアに枠の追加を頼んでください」。
  - `GET /sites/new`・`POST /sites/new`: 欄は 名前・URL・Basic 認証の要否と値・画面の幅（既定 PC とスマホ）・`dataClass`（「ログインした人しか見られない情報（個人情報など）が写るか」、既定「写らない」）・詳細（YAML の文字列）。サイト id は `siteIdFromUrl` を初期値にし、直せる。保存は `state: "onboarding"`、`freeSlot` の枠。続けて最初の撮影（そのサイトだけの daily、`ui-` のキー）を起動し、その run の画面へ移る。
  - `GET /sites/:siteId/settings`・`POST /sites/:siteId/settings`: 名前・画面の幅・詳細の YAML を直す。`slot` は詳細の欄でだけ、空いている枠に替えられる（そのサイトの run が動いているときと、片付け待ちの枠は断る。固定の IP の枠は選べる）。`id` と `dataClass` は変えられない。
  - `POST /sites/:siteId/state`（`state=active|paused`）: 「見守りを始める」「見守りを止める」。`onboarding` から `paused` への変更は 409 で断る。
  - 直す保存は今の `state` を引き継ぐ（枠を移したときだけ `onboarding`）。詳細の YAML に `state` があれば 400。枠を移す保存の画面には、「見守りを始める」をもう一度押すまで毎朝の撮影が止まることを出す。
  - `POST /sites/:siteId/remove`: Task 9 の `removeSite`。確認の画面を挟み、「戻せません」と、同じ id では足し直せないことを書く。
  - どの POST も、`publishGeneration` が `conflict` なら 409 で「先に別の変更が入りました。開き直してください」。デプロイのロックがあれば 409 で「デプロイ中です。終わってからやり直してください」。設定の検査に落ちたら 400 で項目ごとの文（`generationErrorText`）。
  - 監査: 足す・直す・状態・外す・片付けたを、デプロイの記録と同じ形（Firestore の文書に `auditPending: true` で書き、トランザクションの後にログの 1 行を出して外す。`approvals.ts` の出し直しの対象に足す）で、`event: "site_config_changed"`、誰が・いつ・何を（`sources` の前後の差。Basic 認証の値は含めない）を残す。
- [ ] **Step 1: 失敗するテストを書く** — `sites.test.ts`: 「足すと onboarding で空き枠に載り、最初の撮影を起動する」「onboarding のサイトは paused にできない」「直す保存は state を変えず、詳細の YAML の state を断る」「空き枠が無ければ足すボタンを出さない」「間に別の変更があれば 409 と文」「デプロイ中は 409」「外すと retired に載り、同じ id では足せない」「詳細の YAML の誤りは 400 と項目の文」「監査の行にパスワードが無い」。`app.test.ts` の e2e: 「画面から足して最初の撮影の run の画面へ移る」。
- [ ] **Step 2〜4** — Run: `packages/shared/scripts/firestore-emulator.sh node --test packages/web/test/sites.test.ts packages/web/test/app.test.ts` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: 画面を実物で確かめる** — 手元の compose（`docs/development.md`）で、`example.com` 系の撮る対象のサイトを足し、最初の撮影・一括承認・見守りを始める・止める・外すまでを通し、PC とスマホの幅の画面写しを撮る（リポジトリには入れない）。
- [ ] **Step 6: コミット** — `feat: サイトを画面から足す・直す・止める・外せるようにする`

**PR 2 はここまで。**

### Task 11: Basic 認証のパスワードを画面から入れる

**Files:**
- Create: `packages/web/src/site-secrets.ts`
- Modify: `packages/shared/src/site-edit.ts`（`manualSecrets` から `prod` を外す。テストは `site-edit.test.ts`）、`packages/web/src/sites.ts`（足す・直すの処理から呼ぶ。準備のやり直しのルート）、`packages/web/src/site-views.ts`（やり直しのボタン）、`packages/web/src/app.ts`（`deps.launch` を、準備の確認で包む）、`packages/web/package.json`（`@google-cloud/secret-manager` 8.0.0）、`packages/shared/src/platform.ts`（手元では `VG_LOCAL_DIR/secrets/<name>.json` に書く実装）
- Test: `packages/web/test/site-secrets.test.ts`

**Interfaces:**
- Produces:
  - `type SecretWriterApi`（`getSecret`・`updateSecret`（annotations だけ）・`addSecretVersion`・`listSecretVersions`・`disableSecretVersion` の 5 つ。テストで差し替える）
  - `setBasicAuth(api: SecretWriterApi, project: string, slot: string, origin: string, creds: { username: string; password: string }): Promise<Result.Result<void, SecretWriteError>>`: annotation `vg-origin` を `origin` にし、`{username, password, origin}` の新しい版を足し、それより前の有効な版を無効にする。
  - annotation だけを書き直す関数は作らない。URL の origin を変える保存は、パスワードを一緒に受けて `setBasicAuth` を呼び、無ければ 400 で断る（送り先は値と一緒に固定する。設計 6 節）。
  - `clearBasicAuth(api, project, slot)`: 全ての版を無効にし、annotation の `vg-origin` と `vg-site` を消す（外すときと、枠を移したときの元の枠）。失敗は画面に出すだけにする（次の割り当ての準備でもう一度行うため）。
  - `prepareSlot(api, project, slot, siteId, basicAuth?: { origin; creds })`: 割り当てた枠の準備（設計 7 節の 4）。Basic 認証の無いサイトでも必ず呼ぶ。最初に `vg-site` を消し（前に使った枠へ戻したときに、古い印で確認を通さないため）、`basicAuth` があれば `setBasicAuth`、無ければ `clearBasicAuth` を行い、**最後に** annotation `vg-site` に `siteId` を書く。`publishGeneration` が成功した後にだけ呼ぶ。`setBasicAuth` は `vg-site` を変えない。
  - `POST /sites/:siteId/prepare`: `onboarding` のサイトだけ。世代を変えずに、今の枠で `prepareSlot` だけをやり直す。Basic 認証を使うサイトでは、ユーザー名とパスワードを受ける。`onboarding` の間のパスワードの入れ直しも、このルートで行う。監査に残す（値は含めない）。
  - `slotPrepared(api, project, slot, siteId): Promise<boolean>`: `vg-site` が `siteId` と一致するか。`onboarding` のサイトの撮影の起動と「見守りを始める」の前に確かめ、false なら断って、やり直しのボタンを出す。撮影の側は、画面からの起動が全て通る `deps.launch` を包んで 1 か所で確かめる（最初の撮影のほか、今ある更新前後チェックとリリース前チェックの起動も通る）。`active`・`paused` のサイトでは確かめない（移行したサイトは印を持たないため）。
  - サイトの設定には `environments.prod.basicAuthSecret: "vg-<枠>-prod-basic"` を足す（値は設定に書かない）。画面は「設定済み（日時・誰が）」を、最新の版の作成日時と監査の記録から出す。
- [ ] **Step 1: 失敗するテストを書く** — 「足すと annotation と新しい版を書き、前の版を無効にする」「URL の origin を変える保存は、パスワードが無ければ断り、あれば新しい origin と一緒に書く」（Review Focus 4）、「外すと全ての版を無効にし annotation を消す」「枠を移すと、元の枠の版を全て無効にし annotation を消す」「割り当てた枠の前からある版を無効にし、最後に vg-site を書く」「同じ枠を取り合って 409 になった人は、シークレットに触らない」「準備が途中で失敗したサイトは、どの起動（最初の撮影・更新前後・リリース前）も見守りも始められず、やり直すと始められる」「Basic 認証の無いサイトでも、前の値を無効にして vg-site を書く」「前に使った枠へ戻して準備に失敗すると、古い vg-site では通らない」「PR 2 の間に足した onboarding のサイトも、やり直しで進める」「本番の Basic 認証だけのサイトを外しても cleanupRequired にならない」「失敗はパスワードを含まない文で返す」「画面の HTML にパスワードが出ない」。
- [ ] **Step 2〜4** — Run: `node --test packages/web/test/site-secrets.test.ts packages/web/test/sites.test.ts packages/shared/test/site-edit.test.ts` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: コミット** — `feat: Basic 認証のパスワードを画面から入れ、枠のシークレットに送り先と一緒に書く`

### Task 12: 片付け待ちの枠を空きに戻す

**Files:**
- Modify: `packages/web/src/sites.ts`、`site-views.ts`（`GET /sites` に片付け待ちの枠と、要る片付けの一覧）
- Test: `packages/web/test/sites.test.ts`
- Docs: `docs/runbook.md`（サイトが離れた枠の `vg-<枠>-` のシークレットのうち、今の設定が使っていないものを消して「片付けた」を押す手順。`vg-<枠>-prod-basic` は Terraform の管理なので消さず、有効な版を無効にして `vg-origin` と `vg-site` を消す）

**Interfaces:**
- Consumes: Task 9 の `markCleaned`。
- Produces: `POST /slots/:slot/cleaned`。`cleanupRequired` で、サイトが離れた枠だけ（一覧に出すのも同じ）。監査に残す。
- [ ] **Step 1: 失敗するテストを書く** — 「使用中の枠は片付けの一覧に出ず、片付けたを断る」「片付けたを押すまで、ロールのあったサイトの枠は空きにならない」「7 日たつまでは、片付けた後も空きにならない」。
- [ ] **Step 2〜4** — Run: `node --test packages/web/test/sites.test.ts` / Expected: FAIL → 実装 → PASS
- [ ] **Step 5: コミット** — `feat: 外したサイトの片付けを記録し、枠を空きに戻す`

**PR 3 はここまで。**
