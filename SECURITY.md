# セキュリティの報告（Security policy）

## 脆弱性を見つけたとき

公開の issue・Pull Request・Discussions には書かず、このリポジトリの「Security」（画面によっては「Security and quality」）のタブにある「Report a vulnerability」（GitHub の Private vulnerability reporting）から送ってください。報告は、報告者とリポジトリの管理者だけが見られる非公開の場に届きます。ボタンが見当たらないときは、詳細を書かずに issue で連絡先を尋ねてください。

書いてほしいこと:

- 影響（何が読める・書ける・止められるか）
- 再現の手順と、確かめたコミット
- 分かれば、直し方の案

対象は `main` の最新のコミットです。返答や修正の期限は約束できません。公開の時期は、報告者と相談して決めます。

## メンテナーの扱い

メンテナーは、このリポジトリの管理者です。攻撃の手順か、動いている環境の弱点を含む指摘は、重大度によらず、直るまで公開の場に書きません。公開の場は、issue、PR（タイトル・本文・コメント・レビューのコメント）、Discussions、ブランチ名、コミットメッセージ、コードのコメント、テスト名です。レビューで見つけたものも、その場で直せるものも、公開の PR ではなく次の手順で扱います。

1. このリポジトリの Security Advisory の下書きに書きます（外部からの報告は、届いた advisory をそのまま使います）。直す人とデプロイ担当がメンテナーでなければ、advisory の共同作業者に足します（共同作業者は報告の本文を見られるので、足すのは要る人だけにします）
2. 運用する組織の private な複製の clone で、複製の `main` から切ったブランチで直し、複製の PR でレビューしてマージし、デプロイします。advisory の一時的な private fork は使いません。報告者が書き込め、CI も動かず、advisory の Merge は fork の PR をまとめてマージするためです。報告者の修正の案は読むだけにし、メンテナーが自分で書き直します
   - 複製の Cloud Build の CI（`docs/runbook.md` 6 章「Cloud Build の CI」）はサイト設定しか確かめないので、マージの前に `.github/workflows/ci.yml` と同じ検査（型検査、Firestore の emulator を使うテストを含めたテスト、サイト設定、Terraform の fmt・validate・test）を手元で流します
3. デプロイが済んでから、`docs/runbook.md` 6 章「汎用の修正を upstream に出す」の手順（upstream の `main` から切り、複製のコミットを cherry-pick する）で `main` に出します。ブランチ名、コミットメッセージ、PR、コードのコメント、テスト名には修正の内容だけを書き、攻撃の手順と、動いている環境を特定できる情報（サイト・顧客の名前や URL、プロジェクト ID、サービスアカウント・バケットの名前など）を書きません。次に複製へ upstream を取り込むときは、同じ修正が重なるので、取り込んだ後に修正の触れたファイルを `git diff upstream/main -- <ファイル>` で見て、差が無いことを確かめます
4. `main` にマージしてから、advisory の本文から動いている環境を特定できる情報を消し、advisory を公開します

`main` に出すのを複製へのデプロイの後にするのは、このリポジトリが公開で、デプロイが済むまでのあいだ、動いている環境への攻撃の手順を公開することになるためです。コードの修正が要らない弱点（設定や運用の誤りなど）は、1 の下書きで扱い、直したことを下書きに書き残します（公開はしません）。

## In English

Please do not report security vulnerabilities through public issues, pull requests, or discussions. Use "Report a vulnerability" on this repository's "Security" (or "Security and quality") tab, which uses GitHub private vulnerability reporting. Only you and the repository administrators can see the report. If the button is not available, open an issue asking for a contact, without any details. Include the impact, steps to reproduce, and the commit you tested. We cover the latest commit on `main`. We cannot promise a response time, and we will coordinate the disclosure timing with you.
