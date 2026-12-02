# レビュー台帳: visual-guardian（spec.md / implementation-plan.md / concept.md）

## ブリーフ（全レビュアー共通）

### 対象
- docs/spec.md（上位）
- docs/implementation-plan.md（spec と食い違えば spec に従う）
- docs/concept.md（利用者の目線で書いた構想。参考）

### 前提
- GCP 上に自前で作る見た目監視（visual regression）システム。5 サイト × 100 ページ程度
- 小さな運用チーム（TypeScript / Terraform / Google Workspace / Mattermost）が作って保守する
- GitHub の Free プランの private リポジトリでは environment・ブランチ保護が使えない。v1 は GitHub Actions と GCP を連携しない
- Mattermost はインターネットから HTTPS で届く
- 構成の要点: Cloud Workflows → サイト別の撮影ジョブ vg-cap-<site>（最小権限）→ 取り込み vg-ingest（シャードごとの task）→ vg-ops の finalize（集計のみ）。結果画面は Cloud Run（IAP 直結）

### 決定事項（再議論しない）
- 業務システム本番は、更新権限つきアカウントしか無い場合も、リスクを受け入れて撮る
- 顧客情報が写った画像も、導入する組織の Mattermost に投稿してよい
- リリース前チェックは STG のデプロイ前後比較（kind: app のみ）
- SaaS ではなく自前（費用以外の理由。総費用で高いことは spec 2 章に明示。構想作成者との合意は §9 の未決事項）
- CI 連携は v1 から外す。リリース前チェックと本番デプロイの判定・記録は画面で行う
- visual-guardian のデプロイは指名 2 名が手元から deploy.sh で行う
- 途中で止まった実行は再開しない（撮り直しは新しい run）
- 本番デプロイの判定は v1 では「前回の本番デプロイ以降のリリース前チェックが全て完了しているか」だけ。記録は押した時刻で確定。版の連鎖・二時点の判定・decisionRevision は v2（R33 で利用者が決定）
- シャードのロックは期限＋延長ではなく、保持する run と Workflows 実行の生存で判定する（R33）

### 許容範囲
- 脅威モデル: 侵害された 1 サイトが自サイトの結果を偽る・その日の監視を一時的に妨げるのは許容。他サイトの機密性・完全性に届くもの、継続的に全体を止めるものだけを medium 以上とする
- 信頼境界の内側: デプロイ担当 2 名、プロジェクト単位の workflows.invoker を持つ主体
- 強制しない仕組み: 本番デプロイ判定は自主的な確認で強制力は無い（迂回で出せる）。まれな操作順でだけ起きる判定の揺れは low 以下
- 待機中の本番デプロイが後のものに置き換えられることは許容

### 後で確かめる事項（指摘しない）
- P1・P2 で実測すると明記し、手順と代替案があるもの（skip_polling の効き、取り消した Execution の終端判定、vgExecCanceller の Job 単位付与、Chromium の sandbox、40MP でのメモリ、executions.list で引数を読めるか など）

### 既知の制約（指摘しない）
- WP の更新前後チェックで、撮影中に WP を更新しても検知できない
- versionHeader の無い環境（apiOrigins を含む）では版の混在を検知できない
- 更新前後チェックで同じ「前」を複数の更新に使い回すと、間の更新の変化を見逃しうる（画面で警告）

## ラウンドの推移（R1〜R32: Claude 1 本 + Codex 1 本の二者レビュー）

| R | Claude（crit/high/med） | Codex（crit/high/med） | 主な変更 |
|---|---|---|---|
| R1 | 1/3/6 | 0/4/4 | allowPost 本文条件、captured、サイト別 CI |
| R2 | 1/5/5 | 0/2/6 | CI 入口を Pub/Sub、WIF 複合属性、状態機械 |
| R3 | 0/3/6 | 0/0/5 | 判定時刻、応答の冪等 |
| R4 | 0/4/2 | 0/4/4 | 応答の所有、concurrency |
| R5 | 0/3/5 | 0/2/3 | 再開機構を削除して単純化 |
| R6 | 0/1/6 | 0/0/4 | 非同期起動と実行名の即時記録 |
| R7〜R9 | 0/0/2〜3 | （クレジット切れ） | 例外経路、所要時間の基準 |
| R10 | 0/0/2 | （クレジット切れ） | GitHub の Free プランの private リポジトリでは environment が使えないと判明 → CI 連携を v1 から削除 |
| R11〜R24 | 0/0〜1/1〜3 | （クレジット切れ） | 画面ベースの判定、版の連鎖、時刻 T の判定 |
| R25 | 0/0/1 | 0/4/4 | ブラウザ侵害を脅威に追加、サイト別撮影ジョブ |
| R26 | 0/1/3 | 0/3/1 | 撮影ジョブの最小権限化 |
| R27 | 0/0/2 | 0/2/1 | manifest のパスを vg-ops が組み立てる |
| R28 | 0/1/4 | 0/1/4 | ingest をシャード別 task に |
| R29 | 0/0/5 | 0/0/6 | vg-ingest、中継の XSS 対策 |
| R30 | 0/1/3 | 0/0/3 | config 世代、ロック延長 |
| R31 | 0/0/2 | 0/0/4 | 延長専用の枝、prepare の冪等 |
| R32 | 0/1/2 | （クレジット切れ） | prereject の受理条件 |

## R33（multi-perspective-review 開始。Codex はクレジット切れのため 7 観点を Claude エージェントで実施）

| 観点 | crit/high/med/low/nits |
|---|---|
| security | 0/0/2/1/0 |
| concurrency | 0/0/1/2/0 |
| platform-facts | 0/0/1/3/0 |
| consistency | 0/0/4/4/2 |
| operations | 0/0/1/5/0 |
| correctness | 0/0/2/0/0 |
| simplicity | 0/0/3/4/0 |

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | running で拒否した「後」の組が残る。no_valid_before の順序の記述が食い違う | consistency, correctness, concurrency | 受ける |
| 2 | medium | imagesExpireAt の定義が spec 内で食い違う。serverTimestamp からは計算できない | consistency, platform-facts, concurrency | 受ける |
| 3 | medium | 「見た目の判断が残っている」の定義のずれ。修正済みの期限を元の run で見ている | consistency, correctness | 受ける |
| 4 | medium | baselineUrls を run 文書に置くと Firestore 1MiB・Workflows 512KB を超えうる | security, platform-facts | 受ける（run 文書から出す、URL 長の上限） |
| 5 | medium | 結果画面のエスケープと CSP の規則が無い | security | 受ける |
| 6 | medium | WP の更新前後チェックで失敗したときの戻し方が無い | operations | 受ける |
| 7 | medium | 本番デプロイ判定の仕組みが過剰 | simplicity | 利用者が簡素化を選択 |
| 8 | medium | ロックの延長の枝が新しい事故の経路 | simplicity | 受ける（生存判定に変更） |
| 9 | medium | P2・P6 の見積もりが楽観的 | simplicity | 受ける（削減後に見積もり直し） |
| low/nits | — | 拒否の通知、文言一覧、既定の前の条件、deploy の確認範囲、runbook、prereject の 40 桁検査、Jobs の費用下限、vg-launcher の取り消し権限の記述、bot トークンを secret 参照で渡す、テストの文言 | 各観点 | 受ける |
| low | — | ingestExecution の待ちと dedupe を削る、config generation の受け渡しを削る、versionHeader を P6 から外す、後始末の手順 3 の prereject を削る | simplicity | 却下（重複起動と二重 prepare の対策として R30〜R31 で採用済み。versionHeader は決定済みの機能） |

### R33 で反映した箇所
- 判定を簡素化（spec 3 章の v2 行、§5.6 全面、plan 2.5・P6・release.test）。記録は押した時刻（recordedAt）で確定し、版の連鎖・二時点の判定・decisionRevision・testedSha/deployedSha を削除
- ロックを生存判定に変更し延長の枝を削除（spec §5.5、plan 2.1-2・2.2・3.1 locks・P2・store.test）。running 拒否時の pairs 削除、no_valid_before は run 作成時に確定（spec §5.5、plan 2.1-2・2.3）
- imagesExpireAt を finalize の時計で一本化、修正済みは refRunId の期限、「見た目の判断が残っている」の定義を統一（spec §5.5・§5.6、plan 3.1・P6）
- baselineUrls を run から外し件数とハッシュだけ記録、URL 2,048 文字上限、Workflows は mask.fieldPaths（spec §5.5、plan 2.1-2・2.1-3・3.1）。結果画面のエスケープと CSP（spec §5.8、plan P3 e2e）。更新前後チェックの「同じ『前』で撮り直す」（spec §5.1、plan 2.3）
- low/nits: 拒否の本人あて投稿、rejectReason の文言表（plan 3.1）、既定の「前」と deploy.sh の確認を組の条件で絞る、runbook 追記、Jobs 費用下限 $5、bot トークンを secret 参照、vg-launcher の取り消し権限の記述。工数 57 人日（P2 17、P6 9）

## R34（7 観点 + Codex）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/1/0 | 承認 |
| concurrency | 0/0/0/4/0 | 承認 |
| platform-facts | 0/0/0/0/2 | 承認 |
| simplicity | 0/0/0/2/2 | 承認 |
| consistency | 0/0/1/5/2 | 要修正 |
| operations | 0/0/2/4/1 | 要修正 |
| correctness | 0/0/2/3/1 | 要修正 |
| Codex | 0/0/4/0/0 | 要修正 |

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | plan 8 章に testedSha/deployedSha の名残 | consistency, simplicity, operations | 受ける |
| 2 | medium | リリース前チェックの「前」が使えないと「後」を押すまで分からない。SHA の入力誤りから戻れない | operations | 受ける（「前」の完了時に組にできるかを示す。リリース ID は「後」で入れ、組の条件は stgVersionBefore ≠ releaseId） |
| 3 | medium | 失敗シャードのある release-after を同じ「前」で撮り直せない | operations | 受ける |
| 4 | medium | 「見た目の判断が残っている」の定義で修正済みも残っている扱いになる | correctness | 受ける |
| 5 | medium | 確認不要で完了にした「後」が条件 3 を満たしうる | correctness | 受ける |
| 6 | medium | imagesExpireAt が run 単位で public/confidential が混ざる | Codex, correctness, platform-facts | 受ける（サイト別） |
| 7 | medium | baselineUrls の一覧が再試行で復元できない | Codex | 受ける（run 配下の文書に同じトランザクションで保存） |
| 8 | medium | update-after の撮り直しが失敗シャードのときだけ | Codex | 受ける（unconfirmed でも可。pairs は CAS で付け替え） |
| 9 | medium | Workflows の状態の解釈（UNAVAILABLE・未知値・NOT_FOUND・順序） | Codex, concurrency | 受ける（終了は SUCCEEDED/FAILED/CANCELLED/NOT_FOUND のみ。run の state を先に見る） |
| low | — | デプロイのロックは期限なし＋trap＋--unlock に（heartbeat を削除） | simplicity, concurrency, operations | 受ける |
| low/nits | — | リダイレクトを追わない、P2 見出しの人日、spec 417 の時刻の文、P1 の完了条件の依存、plan に URL 2,048 文字、導入時の記録の冪等、refRunId の検証、imagesExpireAt の無い run の判断、期限の境界、二重 prepare はロック取得まで行う、active の「後」は未完了に数える、拒否の投稿の経路、lock_check_failed、version_changed をアラートから外す、gcloud workflows execute、vgExecCanceller の重複、§8 の下限 $5、用語の揺れ | 各観点 | 受ける |

### 反映した箇所（R34）
- リリース ID を「後」で入力する形に変え、組の条件に `stgVersionBefore ≠ releaseId`（same_version）を追加。`already_deployed` を廃止。「前」の完了時に組にできるか・期限・版を本人に投稿（spec 5.1、plan 2.3・3.1）
- 「同じ『前』で撮り直す」を release-after にも広げ、失敗シャードか unconfirmed で可能に。pairs は `retakeOf` で CAS 付け替え（spec 5.1・§7、plan 2.1-2・2.3・3.1・P6）
- 見た目の判断の状態を `resultState`（approve/resolve＝判断済み）に一本化、条件 3 は確認不要の「後」を理由を問わず除外、active の「後」は startedAt を問わず未完了（spec 5.6、plan 2.5・P6・7 章）
- imagesExpireAt をサイト別に、期限の境界・refRunId の検証・期限なし run の拒否を追加。baselineUrls を `baselineUrlChunks` に同じトランザクションで保存（spec 5.5、plan 2.1-2・3.1）
- Workflows 状態の allowlist と `lock_check_failed`（アラート）、デプロイのロックを期限なし＋`--unlock` に、ほか low/nits。工数 58 人日（P6 を 10 人日）、spec 2 章と一致

## R35（6 観点 + Codex。simplicity は R34 承認・今回の修正は仕組みを足さないため省略）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/2/1 | 承認 |
| concurrency | 0/0/0/4/0 | 承認 |
| platform-facts | 0/0/0/3/1 | 承認 |
| consistency | 0/0/1/6/3 | 要修正 |
| operations | 0/0/1/3/1 | 要修正 |
| correctness | 0/0/1/0/0 | 要修正 |
| Codex | 0/0/2/2/0 | 要修正 |

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | 撮り直した古い「後」（unconfirmed だけ）に確認不要を付けられず、条件 4 で未完了のまま | correctness, operations, consistency | 受ける（retakeOf で指された「後」を条件に追加） |
| 2 | medium | resolve の refRunId に元の結果・画像があるかを確かめていない | Codex | 受ける |
| 3 | medium | baselineUrlChunks を件数で分割、URL 上限が文字数 | Codex, platform-facts | 受ける（UTF-8 バイトで分割・検証） |
| low/nits | — | 付け替え CAS（組が無い場合と retakeOf の状態）、L97 の「期限内」、deploy.sh の確認に撮り直せる「前」、基準一覧をトランザクション外で読む、observedVersion の検証、bot をシステム管理者にしない・users/email の P0 確認・DM で送る、triggeredBy のエンコード、サイトマップのリダイレクトの導入時の注意、same_version の文言、「前」の確認できなかったページ数と no_before だけの「後」は撮り直し不可、拒否の投稿は vg-ops、24 時間の起点、args の retakeOf、vgExecCanceller の vg-ingest、--config-only の文言、P1 完了条件の依存、NOT_FOUND は 90 日以内なら lock_check_failed、nits | 各観点 | 受ける |

### 反映した箇所（R35）
- 実行ごとの確認不要の条件に「`retakeOf` に指された古い『後』」を追加。付け替えは組の文書が無い場合も可・`retakeOf` の run が集計済みであることを確認、`retake_mismatch` を追加（spec 5.1・5.6・§7、plan 2.1-2・2.3・3.1・7 章）
- resolve は `refRunId` の同じ resultId の結果・画像・シャードの成功を確認。`scope: visual` の waive は拒否（spec 5.5、plan 3.1）
- URL 上限を UTF-8 2,048 バイト、`baselineUrlChunks` を 900KiB 以下のバイト数で分割、一覧はトランザクション外で読む（spec 5.5、plan 2.1-2・2.1-5・3.1・7 章）
- 本人あて通知を DM に（拒否は vg-ops が投稿、users/email 不可なら対応表）、bot はシステム管理者にしない、版の文字列は 40 桁検証、P0 に users/email と DM の確認（spec 5.7、plan 2.3・P0）
- NOT_FOUND は 90 日以内なら lock_check_failed、24 時間の起点を completedAt、deploy.sh の確認に撮り直せる「前」、サイトマップは最終 URL を設定、P1 の確認に手作りの run 文書・ACTIVE の確認、8 章に待ち時間の合意。工数は 58 人日のまま

## R36（6 観点 + Codex）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/3/0 | 承認 |
| concurrency | 0/0/0/1/1 | 承認 |
| correctness | 0/0/0/3/0 | 承認 |
| platform-facts | 0/0/0/2/1 | 承認 |
| operations | 0/0/1/4/1 | 要修正 |
| consistency | 0/0/2/6/1 | 要修正 |
| Codex | 0/0/3/0/0 | 要修正 |

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | 実行ごとの確認不要の条件が、§7 の案内に対して狭く、拒否された撮り直しの retakeOf を足場にすると広い | operations, consistency, Codex, correctness, concurrency | 受ける（終端の release-after / update-after 全てに理由付きで付けられる。条件 3 では数えない。付け替えの CAS で kind・サイト・環境・pairedBeforeRunId の一致を確かめる） |
| 2 | medium | refRunId の結果が unchanged だと画像が無く resolve できない | consistency, correctness | 受ける（unchanged ならシャードの成功だけを確かめる） |
| 3 | medium | email→user の代替経路（対応表の置き場所・形式・ID の引き方）が未定義 | Codex, security, operations | 受ける（config/mattermost-users.yaml に email→user ID。DM は [botId, userId]） |
| 4 | medium | 検証した observedVersion の保存先が無い | Codex, security | 受ける（shards.observedVersion。検証に通らなければ "unreadable"） |
| low/nits | — | bot の権限の書き方（Member のまま、System Admin と post:all を付けない）、URL は `new URL(u).href === u` だけ受け付ける、90 日の起点の書き方、release-before 完了の DM と件数、24 時間の起点の直し漏れ、P1 のスタブ vg-run.yaml、後始末が書いた拒否の投稿者、期限切れの「前」に撮り直しボタンを出さない、確認できなかったページを全て判断した「前」を deploy.sh の確認から外す、runbook に対応表の更新と引けないときの警告ログ、unlock の NOT_FOUND を明示指定で終わったとみなすオプション、failedCondition に retake_mismatch、bot の投稿本文に撮影由来の文字列を入れない一般則、組の create/update、spec 584 の文の整理 | 各観点 | 受ける |

### 反映した箇所
- #1: 実行ごとの確認不要を終わりの状態の release-after・update-after 全てに広げた（spec 5.6-4、plan 3.1、store.test）。付け替えの CAS に kind・サイト・環境・pairedBeforeRunId の一致と撮り直しの条件を追加し、create/update を明記（spec 5.1、plan 2.1-2・2.3）
- #2: resolve の参照先が unchanged なら画像を求めない（spec 5.5、plan 3.1、store.test）
- #3: `config/mattermost-users.yaml`（email → user ID）と `[botUserId, userId]` の DM、`dm_unresolved`、P0 の 403 の模擬と create_direct_channel の確認（spec 5.7・§7、plan 2.3・P0・P1・notify.test・runbook）
- #4: `shards.observedVersion`・`versionAtClose`（検証済みの値か `unreadable`）（plan 2.1-4・3.1・ingest.test、spec 5.7）
- low/nits: bot の権限の書き方、`new URL(u).href === u`、90 日の書き方、release-before 完了の DM と件数、24 時間の起点、P1 のスタブ vg-run.yaml、後始末の拒否の投稿者、期限切れの「前」の撮り直しボタン、deploy.sh の確認の除外、`--assume-not-found-ended`、retake_mismatch の文言、投稿本文の一般則、spec 584 の整理。工数は 58 人日のまま

## R37（7 観点 + Codex。全観点での確認）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/0/0 | 承認 |
| concurrency | 0/0/0/2/0 | 承認 |
| platform-facts | 0/0/0/0/0 | 承認 |
| consistency | 0/0/0/6/2 | 承認 |
| operations | 0/0/0/4/1 | 承認 |
| simplicity | 0/0/1/2/0 | 要修正 |
| correctness | 0/0/1/5/0 | 要修正 |
| Codex | 0/0/2/0/0 | 要修正 |

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | 「1 つの前に 1 つの後」の制約（pairs）は判定に使われず、削除・付け替え・確認の条件を増やし続けている（R34〜R36 で 4 回 medium） | simplicity（concurrency・operations・correctness・consistency の low も同じ領域） | 受ける（制約を削除。撮り直しは同じ「前」で「後」を押し直すだけ） |
| 2 | medium | resolve の参照先が unchanged だと、直っていなくても修正済みにできる | correctness | 受ける（resolve を削除。差し戻しは古い「後」への実行ごとの確認不要（理由付き）で片付ける） |
| 3 | medium | 確認できなかったページの確認不要の scope が無い | Codex | 受ける（scope: unconfirmed を追加） |
| 4 | medium | DM の経路が閉じていない（bot の ID、対応表の同期先、DM 作成の失敗） | Codex | 受ける |
| low/nits | — | --assume-not-found-ended の受け渡しと spec の例外、dm_unresolved をアラートに、チャンネル投稿に宛先を入れる、notify:false でも DM は送る、URL の正規化と重複除去を撮影側で行う、ingest 前の拒否の版は「読めない値」、P0 の DM 確認を実 ID で行い対応表の経路は P6 へ、RestrictDirectMessage の確認、監視のアラート数、P6 の完了条件の件数 | 各観点 | 受ける |

### 反映した箇所
- 組の制約の削除: spec 5.1（1 つの「前」を何度でも使える、撮り直しは押し直すだけ）・5.5（組の削除の手順を外し後始末は 4 手順）、plan 2.1-2・2.2・2.3・3.1（`pairs`・`retakeOf`・`retake_mismatch` を削除）・10.2（deploy.sh の確認を 1 条件に）。同じ「前」で 2 回目の update-after の承認は基準を更新しない（spec 5.5、plan 3.1）
- resolve の削除: spec 5.5・5.6-4、plan 2.5・3.1・P3・P6・release.test・store.test。差し戻しは古い「後」への `scope: run` の確認不要（理由付き）で片付ける
- `scope: unconfirmed` の追加: spec 5.5・5.6-4、plan 3.1（approvals の scope と decision の制約）・P6・release.test・store.test
- DM の経路: `users/me` で bot ID、対応表は `sites/<generation>.json` の `mattermostUsers` に同梱、DM 失敗時は通知チャンネルに宛先付きで投稿し `dm_unresolved`（アラートに追加）、`notify: false` でも DM、P0 は実 ID で DM（同じチームにいない人を含む）、対応表の経路は P6（spec 4.1・5.7・7、plan 2.3・3.2・4・P0・P6・10.2）
- low: `assumeNotFoundEnded` を vg-run の入力と unlock の args に通す、URL の直列化と重複除去を撮影側で行う（spec 5.2-1、plan 2.1-4・urls.test）、ingest 前の拒否の版は「読めない値」、監視のアラート数。工数は P6 を 9 人日にして合計 57 人日（spec 2 章も 57 人日・約 68 か月・C 案 47 人日）

## R38（7 観点 + Codex。全観点での確認）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/0/0 | 承認 |
| platform-facts | 0/0/0/0/0 | 承認 |
| simplicity | 0/0/0/2/0 | 承認 |
| concurrency | 0/0/0/1/0 | 承認 |
| Codex | 0/0/0/0/0 | 承認 |
| correctness | 0/0/1/1/0 | 要修正 |
| operations | 0/0/1/3/0 | 要修正 |
| consistency | 0/0/1/3/2 | 要修正 |

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | 1 つの「前」を別のリリースの「後」に使い回すと、間の版で足した要素の消失を見逃す | correctness | 受ける（release-* は、rejected 以外の「後」が全て同じ releaseId のときだけ組にできる。update-* は使い回しを画面で警告し既知の制約に） |
| 2 | medium | version_changed の撮り直しの案内のとおりに押すと version_mismatch で詰まる | operations | 受ける（「自分の版を STG に入れ直してから同じ『前』で押す」に。versionAtClose を示す） |
| 3 | medium | store.test に「判断を終えた run には確認不要を付けられない」が残る（R37 low の直し漏れ） | consistency | 受ける |
| low | — | 条件 3 に比べたページが 1 件以上、update-after の 2 回目の承認の 412 の扱い、deploy.sh の一覧に撮った人と使用状況・--infra-only の待ち 60 分、runbook のトークン更新とサイト削除の実行者とコマンド、判定の未完了の理由ごとの文言表、sitemap_failed が 3 日続いたらアラート、撮り直しボタンの条件の書き方、P1 の notify の除外に DM、P6 の dm_unresolved のアラート確認を P4 以降へ、beforeRunId の名前の統一、no_valid_before の条件一覧 | 各観点 | 受ける |
| low | — | DM の宛先の経路を P0 の結果で 1 つに絞る | simplicity | 却下（サーバーのプライバシー設定が運用中に変わっても自動で切り替わる。対応表の保守は小さい） |
| low | — | 「同じ『前』で撮り直す」ボタンをやめて案内 1 行に | simplicity | 却下（技術がわからない利用者が 1 回の操作で撮り直せることを優先） |

### R38 で反映した箇所

- 「前」の使い回し: release-* は rejected 以外の「後」が全て同じ releaseId のときだけ組（`used_for_other_release`）。update-* は警告と既知の制約（spec 5.1、plan 2.3・3.1・release.test・P6）
- version_changed の撮り直しは「自分の版を STG に入れ直してから同じ『前』で同じ SHA」と案内し、`versionAtClose` を示す（spec 5.1・7 章、plan 2.3・P6）
- store.test の「判断を終えた run には付けられない」を「付けられる」に。条件 3 に比べたページが 1 件以上（spec 5.6、plan 2.5・P6・release.test）
- low: update-after の 2 回目の承認はファイルを作らず承認だけ（plan 3.2）、deploy.sh の一覧に撮った人と使用状況・--infra-only の待ち 60 分、runbook の delete-site.sh と mattermost_token_version、判定の未完了の文言表、sitemap_failed_repeated（2.4・監視 8 つ）、撮り直しボタンの条件、notify:false でも DM、dm_unresolved はログまで、beforeRunId に統一、no_valid_before の条件一覧
- 工数: P6 を 10 人日にして合計 58 人日（spec 2 章も 58 人日・C 案 48 人日）

## R39（7 観点 + Codex。全観点での確認）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/2/0 | 承認 |
| simplicity | 0/0/0/1/0 | 承認 |
| platform-facts | 0/0/0/1/0 | 承認 |
| consistency | 0/0/0/4/3 | 承認 |
| concurrency | 0/0/0/1/0 | 承認 |
| correctness | 0/0/1/1/0 | 要修正 |
| operations | 0/0/1/2/1 | 要修正 |
| Codex | 0/1/1/0/0 | 要修正 |

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | used_for_other_release で拒否された後の戻し方が無く、STG を元の版に戻すと防ぎたい見逃しが起きる | correctness | 受ける（条件を deployed_since_before に置き換え） |
| 2 | medium | 修正版（A1→A2）の確かめ直しが used_for_other_release で詰まる | operations | 受ける（同上。本番に出す前の確かめ直しは通る） |
| 3 | high | used_for_other_release のクエリ（等価＋!=）に複合インデックスが無い | Codex, simplicity, platform-facts, consistency, concurrency | 受ける（クエリをやめ deploymentGuards の 1 件読みに。他のクエリは等価だけで引きコードで絞る） |
| 4 | medium | plan 3.2 の update-after の 412 の扱いが 2 段落で矛盾 | Codex | 受ける |
| low/nits | — | update-* の撮り直し時の警告文言、警告の投稿者、spec の警告対象の書き方、runbook のサイト削除の順序とシークレット削除、bot トークンの旧版取り消し、deploying の文言に持ち主、deploy.sh の確認の簡素化（configHash の割り出しと ops-onboard- の除外をやめる）、store.test の同時起動、試験運用の日数、failedCondition の識別子 | 各観点 | 受ける |

### 反映した箇所
- 組の条件を `used_for_other_release`（クエリ）から `deployed_since_before`（`deploymentGuards` の最新記録 1 件の `recordedAt` と「前」の `completedAt` の比較）に置き換え、spec 5.1・§7 の戻し方・5.6 の記録後の案内、plan 2.3・3.1・P6・release.test・store.test を合わせた
- update-* の警告は prepare が投稿し、撮り直し時は文言を変える。`beforeRunId ==` の等価だけで引く
- plan 3.2 で update-after の版の進みは承認だけを記録する段落を優先と明記し、412 のテストを追加
- deploy.sh の確認を「組の条件を満たす 24 時間以内の前の一覧を出して止まる」に一本化（configHash の割り出し・ops-onboard- の除外を削除）。runbook のサイト削除とトークン更新、deploying の文言、failedCondition の識別子、試験運用の日数を直した
- 工数は 58 人日のまま（spec 2 章と一致）

## R40（7 観点 + Codex。全観点での確認）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/1/1 | 承認 |
| simplicity | 0/0/0/1/0 | 承認 |
| concurrency | 0/0/0/1/0 | 承認 |
| platform-facts | 0/0/0/0/0 | 承認 |
| correctness | 0/0/0/2/0 | 承認 |
| consistency | 0/0/0/5/2 | 承認 |
| operations | 0/0/1/2/0 | 要修正 |
| Codex | 0/0/0/0/0 | 承認 |

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | deployed_since_before が「前」の版＝本番に出した版でも拒否する。撮影中に別の版が出た場合は通してしまう | operations（correctness・concurrency・simplicity・consistency の low も同じ） | 受ける（使えなくなるのは「記録の recordedAt が『前』の startedAt 以後で、かつ記録の sha が『前』の stgVersionBefore と違う」ときだけ） |
| low/nits | — | 押し忘れは見逃しの方向にも倒れる、deployed_since_before の「前」に撮り直しボタンを出さない、update-* の警告は vg-web の画面で出す（prepare の確認と DM をやめる）、利用者向けの文言「撮った後に本番に別の版が出た『前』」、failedCondition に before_failed、既定の「前」の triggeredBy はコードで絞る、delete-site.sh は artifacts を lifecycle に任せる、bot トークンの旧版の無効化はデプロイ担当が vg-tf-admin で、spec 176・584 の書き方、台帳の R39 の重複 | 各観点 | 受ける |

### 反映した箇所
- spec 5.1・plan 2.3 の組の条件を「撮影の開始（startedAt）以後に別の版の記録がある」に変え、理由と release.test・P6 のケース（同じ版の記録なら組になる、撮影中に別の版が出たら組にならない）を足した
- update-* の警告を vg-web の「後を撮って比べる」の画面に移し、prepare の確認と DM をやめた（gcloud からは出ないと注記）。撮り直しボタンは deployed_since_before の「前」にも出さない
- 押し忘れの記述（spec 5.6、plan 8 章・runbook）、利用者向けの文言、failedCondition（before_failed を追加、not_finished は撮影中だけ）、triggeredBy の絞り込み、delete-site.sh と bot トークンの旧版の無効化、spec 176・584 を直した
- 台帳の R39 の重複節を 1 つにまとめた。工数は 58 人日のまま（spec 2 章と一致）

## R41（7 観点。Codex はクレジット切れで途中停止）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/0/0 | 承認 |
| concurrency | 0/0/0/0/0 | 承認 |
| simplicity | 0/0/0/1/0 | 承認 |
| platform-facts | 0/0/0/0/1 | 承認 |
| operations | 0/0/0/2/1 | 承認 |
| consistency | 0/0/1/1/1 | 要修正 |
| correctness | 0/0/1/1/1 | 要修正 |
| Codex | — | 未完了（クレジット切れ） |

Codex が使えない場合は、同じ観点を Claude のエージェントで代替し、台帳に記録する。

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | store.test に R39 の deployed_since_before の条件（completedAt との比較、版の比較なし）が残る | consistency, correctness（security・platform-facts・operations も観点外で指摘） | 受ける |
| low/nits | — | spec 449・plan 698 の書き方、release.test の update-* の警告、「本番に出した」の SHA の検証と小文字化、「前」の完了通知で deployed_since_before を判定、戻し先を「本番に出た版を含む版」に、delete-site.sh の --dry-run と P7 の完了条件、Job のリビジョンの書き方 | 各観点 | 受ける |
| 追加 | — | Codex が検証しかけた 2 点: (a) 撮影側の手順に画素数の上限（40MP）が抜けていた → 追加。(b) 基準画像を更新した承認の後の判断が未定義 → 受け付けないと定めた | Codex（途中） | 受ける |

### R41 で反映した箇所
- plan 7 章 store.test の deployed_since_before を startedAt と sha の比較に直した。承認で基準を更新した結果への差し戻しの拒否をテストに追加
- spec 449・plan 698 の条件の書き方、release.test の警告の記述、plan 2.5 の SHA の検証と小文字化
- plan 2.1-5・2.3 の「前」の完了通知に deployed_since_before の判定を追加。spec §7・plan 3.1 の戻し先の文言
- plan P2 の撮影手順に画素数の上限を追加。spec 5.5 に基準を更新した承認の後の判断を受け付けない規則を追加
- plan P7 の delete-site.sh を --dry-run の後に実行する形にし、完了条件を 1 行追加。bot トークンの更新の書き方を直した

## R42（7 観点 + Codex の代替。Codex はクレジット切れのため、観点を限定しない外部レビュアーを Claude の general-purpose エージェントで代替）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/1/0 | 承認 |
| simplicity | 0/0/0/0/0 | 承認 |
| concurrency | 0/0/0/1/0 | 承認 |
| consistency | 0/0/0/3/1 | 承認 |
| platform-facts | 0/0/0/1/1 | 承認 |
| operations | 0/0/0/3/1 | 承認 |
| correctness | 0/0/1/1/1 | 要修正 |
| Codex の代替（Claude） | 0/0/1/5/1 | 要修正 |

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | 基準を更新した承認の後の案内「次の見守りで差し戻して」が実行できない（翌朝は「異常なし」になり、差し戻しは基準を変えない） | correctness, Codex の代替（consistency・concurrency の low も同じ領域） | 受ける（文言を「戻せない。直すと次の比較で違いとして出るので承認する」に。missing の承認も対象。確認はトランザクションの中） |
| low/nits | — | 画素数の上限の反映漏れ（P1 の設定値、too_large の条件、guard.test）、PC 幅の実質の上限（高さの既定を 27,000px に）、spec の計算、Chromium の高さ 16,384px の実測、「組にできるか」に deployed_since_before、deployments の notifyAttempts・notifyFailed、vg-web での SHA の正規化と検証、基盤の更新の手順の --force、記録で使えなくなった「前」の撮った人への DM、サイトを取り違えて記録したときの runbook、delete-site.sh の引数の検証、P6 の完了条件の整理 | 各観点 | 受ける |
| low | — | --config-only では configHash が変わるサイトの「前」だけを一覧に出す | operations | 却下（R39 で確認を簡素にするために configHash の割り出しをやめた。--force で続行できる） |
| low | — | 区切りより前に完了した「後」を条件 3 に数える範囲と deployed_since_before の範囲が揃わない | operations（観点外） | 却下（判定は強制しない自主的な確認で、許容範囲の揺れ） |

### R42 で反映した箇所
- spec 5.5: 基準を更新した承認の後の文言と、対象（missing の承認を含む、scope: visual だけ、確認はトランザクションの中）
- spec 5.1・5.2-4、plan 2.3・3.1・P1・P2・7 章・10.3: 「組にできるか」に deployed_since_before、画素数の上限と高さ 27,000px、16,384px の実測、notifyAttempts、記録時の DM、--force
- plan 2.1-1・P7 runbook: vg-web での SHA の正規化、delete-site.sh の引数の検証、サイトの取り違えの手順

## R43（7 観点 + Codex の代替。Codex はクレジット切れのため Claude general-purpose で代替）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/0/0 | 承認 |
| concurrency | 0/0/0/1/0 | 承認 |
| simplicity | 0/0/0/1/0 | 承認 |
| platform-facts | 0/0/0/0/1 | 承認 |
| consistency | 0/0/0/3/1 | 承認 |
| correctness | 0/0/0/2/1 | 承認 |
| operations | 0/0/0/4/0 | 承認 |
| Codex の代替 | 0/0/1/2/0 | 要修正 |

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | 幅の違う 2 枚の比較が未定義。pixelmatch が例外を投げ、1 ページの横はみ出しでシャード全体が ingest_failed になる | Codex の代替 | 受ける（幅も高さも大きいほうに合わせて埋める。幅か高さが 2px 以上違えば変化あり。安定化・持ち越しも同じ関数） |
| low/nits | — | 画素数で切る順序と fullPage、画面幅ごとの高さの上限（threshold.maxHeightPx 等）、原因の表に too_tall、記録後の DM から本人を外す・spec に明記、取り違えの runbook、アラートごとの手順表、missing 承認でも baselineVersionTo、store.test の逆側のケース、missing 承認時の文言、SHA の空白除去、サイト id を使い回さない、「全件は」の範囲、DM 対象の 24 時間の起点 | 各観点 | 受ける |

### 反映した箇所
- spec 5.4-5・plan P2 diff.ts・diff.test: 大きさの違う 2 枚の扱い
- spec 4.1・5.2-4、plan P1・P2・guard.test: `threshold.maxHeightPx`（画面幅ごと）・`maxWidthFactor`・`maxPixels`、切る順序、`fullPage` と `clip`
- spec 5.5・5.6、plan 2.5・3.1・P3b・store.test: missing 承認の文言と `baselineVersionTo`、記録後の DM の対象
- plan 試験運用の原因の表、P7 runbook（取り違え、サイト id、アラートごとの表）、spec 5.2-6・plan 3.1 の「全件は」

## R44（7 観点 + Codex の代替。Codex はクレジット切れのため Claude general-purpose で代替）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/1/0 | 承認 |
| simplicity | 0/0/0/2/0 | 承認 |
| concurrency | 0/0/0/1/0 | 承認 |
| correctness | 0/0/0/3/1 | 承認 |
| consistency | 0/0/0/4/2 | 承認 |
| operations | 0/0/0/4/2 | 承認 |
| platform-facts | 0/0/0/1/0 | 承認 |
| Codex の代替 | 0/0/1/3/1 | 要修正 |

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | medium | 大きさの違う 2 枚を埋めた後の画素数（max 幅 × max 高さ）が `maxPixels` の外にあり、1 ページで取り込みのメモリが尽きて毎日 ingest_failed になる | Codex の代替（correctness・consistency の low、platform-facts の観点外の medium も同じ） | 受ける（超えるときは pixelmatch を呼ばずに変化あり、領域は重なる範囲だけ。P2 の実測に含める） |
| 2 | low | `maxPixels`・`maxWidthFactor` をサイト設定で上げられ、メモリの前提を崩せる | security, simplicity | 受ける（shared の定数に。設定は `maxHeightPx` だけで、画面幅 × 高さ ≤ `MAX_PIXELS` をスキーマで検査。tablet の既定は 48,000px） |
| 3 | low | 1px の大きさの違いが未定義 | correctness, consistency | 弱めて受ける（「出ない色で埋める」は採らない。pixelmatch は透明な画素を白と合成するので、出ない色を決められない。大きさが違えば 1px でも変化ありと明記） |
| 4 | low | 記録後の DM の除外が spec（記録した本人）と plan（同じ releaseId の「後」）で違う。DM 前に落ちた場合が未定義 | consistency, operations, Codex の代替 | 受ける（plan を spec に合わせ triggeredBy で外す。送り直さず「後」の拒否で気づく） |
| 5 | low | 運用: 同じロールの login_failed が続いても鳴らない、デプロイの戻し方、アラート表に Workflows の失敗と予算が無い、`--unlock` は運用チームが実行できない、利用者の追加に IAP のグループが無い、期限切れの更新前後チェックの案内 | operations | 受ける |
| low/nits | — | 寸法の測り方（Playwright と同じ式、remove の後）、「4 倍」の固定の記述、`widthDelta`、16,384px の代替の書き場所、領域 0 件のときの通知の切り出し、直前の世代の設定を残す理由、PC の too_tall の対処 | 各観点 | 受ける |

### 反映した箇所
- spec 4.1・5.2-4・5.4-5、plan P1（threshold）・2.1-4・2.1-5（IHDR の確認）・P2 diff.ts・shoot.ts・完了条件（埋めた後の組のメモリ、16,384px は上限を下げるのが先）・config.test・diff.test・guard.test・ingest.test・3.1 `widthDelta`・8 章のリスク表・試験運用の原因の表
- spec 5.6・plan 2.5: 記録後の DM の除外と送り直さないこと
- spec 5.1・plan 2.3 の拒否の表: 期限切れの更新前後チェックの案内
- spec 5.7・plan 2.1-5・P3b notify.ts: 領域 0 件のときの切り出し
- spec 7 章（監視、権限、直前の世代）・plan 2.4・4 章の監視・P7 runbook（login_failed_repeated、デプロイの戻し方、アラート表、利用者の追加・削除）

## R45（7 観点 + Codex の代替。Codex はクレジット切れのため Claude general-purpose で代替）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/0/1 | 承認 |
| simplicity | 0/0/0/1/0 | 承認 |
| concurrency | 0/0/0/0/0 | 承認 |
| correctness | 0/0/0/3/1 | 承認 |
| consistency | 0/0/0/3/1 | 承認 |
| operations | 0/0/0/3/0 | 承認 |
| platform-facts | 0/0/0/2/0 | 承認 |
| Codex の代替 | 0/0/0/4/1 | 承認 |

全観点が承認（medium 以上 0 件）。終わる条件を満たした。

### 統合した指摘と採否

| # | 重大度 | 指摘 | 観点 | 採否 |
|---|---|---|---|---|
| 1 | low | 大きさの違う 2 枚の扱いが「埋める」「埋めた後が上限を超えたら比べない」「領域 0 件の切り出し」の 3 つに分かれ、領域の作り方も二通りに読める。「透明な画素を白と合成する」は v7 以降の pixelmatch では誤り（市松模様と合成） | simplicity, correctness, consistency, platform-facts, Codex の代替 | 受ける（埋めるのをやめ、重なる範囲を切り出して比べ、はみ出した帯を領域として足す。3 つの仕組みと誤った理由文は消える） |
| 2 | low | 位置ずれの許容の色の差の式が未定義 | platform-facts | 受ける（pixelmatch の版を固定し、その版の `colorDelta` の式を写す） |
| 3 | low | 測ってから撮るまでにページが伸びると上限を超える。高さと画素数の両方を超えたときの理由が未定義 | correctness | 受ける（`clip` は常に上限の大きさで渡す。両方なら `too_large`） |
| 4 | low/nits | `maxHeightPx` が正の整数でなくても通る。一部の画面幅だけ書いたときの扱い | security, correctness | 受ける |
| 5 | low | 更新前後チェックの「前」の完了の宛先、plan 2.3 の期限切れの案内が spec と食い違う | operations, consistency | 受ける（本人に DM。2.3 は 3.1 の案内を参照） |
| 6 | low | サイトを足した日に `daily_overdue` が誤って出る | operations | 受ける（初回は `kind: daily` の `ops-` キーで撮る。コマンド例付き） |
| 7 | low | 疎通確認で止まったデプロイの扱い | operations | 受ける（3:00 までに revert、間に合わなければ `vg-daily` を一時停止） |
| 8 | low | `login_failed_repeated` の判定の材料と日ごとの run の選び方、テストが無い | consistency, Codex の代替 | 受ける（`shards.loginFailedRoles[]`、その日に集計済みの最新の run。store.test。1 日 2 通届くことを runbook に） |
| 9 | low | スマホ 60,000px・タブレット 48,000px の写りを確かめていない | Codex の代替 | 受ける（P4 の完了条件） |
| 10 | low | 1 枚 50MB の上限で写真の多いページが毎日 `too_large` になりうる | correctness | 弱めて受ける（上限値を画素数から決め直すのは採らない。P2 で写真の多い 40MP 近いページの PNG の大きさを測り、その結果で見直す） |
| nits | — | タブレットの既定はほぼ上限なので原因の表で PC と同じ扱いに | consistency | 受ける |

### 反映した箇所
- spec 5.4-5・5.7、plan 2.1-5・P2 diff.ts・完了条件・P3b notify.ts・diff.test: 重なる範囲で比べ、はみ出した帯を領域にする。埋める処理・上限超えの分岐・領域 0 件の切り出しを削除
- plan P2 diff.ts: pixelmatch の版の固定と `colorDelta` の式
- spec 5.2-4、plan P2 shoot.ts・P1 threshold・config.test: `clip` を常に渡す、`too_large` の優先、`maxHeightPx` の検査と既定値の補完
- spec 5.1・5.7、plan 2.1-5・2.3: 更新前後チェックの「前」の完了の DM、期限切れの案内
- spec 7 章のサイトの追加、plan 6 章の手順 7: 初回撮影のコマンド
- plan 2.4-4・3.1 shards・store.test・P7 runbook・P4 完了条件・試験運用の原因の表

### R45 反映後の確認（correctness・consistency）

| 観点 | critical | high | medium | low | nits | 判定 |
|---|---|---|---|---|---|---|
| correctness | 0 | 0 | 1 | 4 | 0 | 要修正 |
| consistency | 0 | 0 | 1 | 2 | 0 | 要修正 |

| # | 重大度 | 指摘 | 採否 |
|---|---|---|---|
| 1 | medium（2 観点が一致） | 差分画像を描くキャンバスが未定義。ページが縮むと「前」にしかない帯が「後」の外に出て、切り出し（pngjs の bitblt）が範囲外で例外になり、そのシャードが毎日 `ingest_failed` になる | 受ける。差分画像は「後」に描き、領域は「後」の範囲に詰め、「前」にしかない帯は「後」の下端・右端に接する 1px 以上の帯として残す。切り出しも差分画像の範囲に詰める |
| 2 | low | 帯の領域に `minRegionPx` を当てるかが未定義 | 受ける。帯は `minRegionPx` に関わらず残す |
| 3 | low | 「上限の大きさの `clip`」が二通りに読める | 受ける。`clipW`・`clipH` を式で書く |
| 4 | low | 測ってから撮るまでにページが伸びると、切れた画像に印が付かない | 受ける。撮った後に測り直し、`clip` に達していて実寸がそれを超えれば切れたものとして扱う |
| 5 | low | ページが 0 件のロールが `loginFailedRoles` に入り、`login_failed_repeated` が誤って出る | 受ける。ページが 1 件以上あるロールだけを対象にする |
| 6 | low（2 観点が一致） | 「メモリは上限内の 2 枚を超えない」は、幅の違う組の切り出しの複製を含めると成り立たない | 受ける。理由の文を消し、切り出したら元の画像を手放すこととし、P2 の実測に幅も高さも違う 40MP 近い組を足す |

反映した箇所: spec 5.2-4（`clip` の式と撮影後の測り直し）・5.4-5（帯と `minRegionPx`、理由の文の削除）・5.4-6（差分画像のキャンバス）・5.7（切り出しを詰める）。plan 2.1-5（メモリ、`loginFailedRoles` の条件）・2.4-4・P2 `shoot.ts`・`diff.ts`・完了条件・P3b `notify.ts`・diff.test・notify.test・store.test。工数は 58 人日のまま。

## R46（7 観点 + Codex の代替。Codex はクレジット切れが続くため、最初から Claude general-purpose で代替）

| 観点 | crit/high/med/low/nits | 判定 |
|---|---|---|
| security | 0/0/0/0/0 | 承認 |
| simplicity | 0/0/0/0/0 | 承認 |
| concurrency | 0/0/0/2/0 | 承認 |
| operations | 0/0/0/1/1 | 承認 |
| consistency | 0/0/0/4/0 | 承認 |
| correctness | 0/0/0/3/1 | 承認 |
| platform-facts | 0/0/0/1/0 | 承認 |
| Codex 代替（general-purpose） | 0/0/0/2/1 | 承認 |

| # | 重大度 | 指摘 | 採否 |
|---|---|---|---|
| 1 | low（2 観点が一致） | 撮影後の測り直しで remove のスタイルが外れ、remove した要素の分だけ大きく測れて「切れた」と誤判定する | 受ける。測り直しも remove を当て直した状態で行う |
| 2 | low（4 観点が一致） | どの上限も超えていないのに測り直しで切れていた場合（撮るまでに幅が伸びた）の理由が未定義 | 受ける。`too_large` にする |
| 3 | low（3 観点が一致） | 撮影後の測り直し、`maxHeightPx` の補完、右端の帯、`clip` を実寸に詰める挙動を確かめるテストが無い | 受ける。guard.test・config.test・diff.test・P2 の完了条件に足す |
| 4 | nits（2 観点） | 帯の領域が `regions` の 50 件の上限で切られうる。右下の角をどちらの帯に含めるかが未定義 | 受ける。帯は上限の対象外、角は右の帯に含める |
| 5 | low | P6 の完了条件の `no_version_url` はスキーマで弾かれるため再現できない | 受ける。完了条件をスキーマの検査に替え、`rejectReason` は多重の防御として残す |
| 6 | low | `cleanup_failed` を拾う監視が無い | 受ける。`severity: ERROR` で出し、既存の Workflows の失敗のアラートで拾う |
| 7 | low | `*_repeated` の「直近 3 日」と日の決め方が未定義 | 受ける。今日を含む JST の 3 日、日は `startedAt`、集計済みの run が無い日は続いたとみなさない |
| 8 | low・nits | 疎通確認で止まったときに一時停止した `vg-daily` の再開と撮り直しが無い。runbook のサイトの追加に初回撮影が無い | 受ける。runbook に足す |

反映した箇所: spec 5.2-4（測り直しの remove、上限に達しない切れの扱い）・5.4-5（帯の上限の対象外、右下の角）。plan 2.1-5（`cleanup_failed`）・2.4-4（日の数え方）・3.1 results の `regions`・P2 `shoot.ts`・`diff.ts`・完了条件・P4 の runbook の作業項目・P6 の完了条件・P7 runbook・diff.test・config.test・guard.test。工数は 58 人日のまま。

全観点が承認したラウンド（R46）で終了。R46 の low は明確化のみのため再レビューしない。
