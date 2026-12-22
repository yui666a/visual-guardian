# セキュリティの報告（Security policy）

## 脆弱性を見つけたとき

公開の issue・Pull Request・Discussions には書かず、このリポジトリの「Security」（画面によっては「Security and quality」）のタブにある「Report a vulnerability」（GitHub の Private vulnerability reporting）から送ってください。報告は、報告者とリポジトリの管理者（と、直すために共同作業者に足した人）だけが見られる非公開の場に届きます。ボタンが見当たらないときは、詳細を書かずに issue で連絡先を尋ねてください。

書いてほしいこと:

- 影響（何が読める・書ける・止められるか）
- 再現の手順と、確かめたコミット
- 分かれば、直し方の案

対象は `main` の最新のコミットです。返答や修正の期限は約束できません。公開の時期は、報告者と相談して決めます。

## メンテナーの扱い

攻撃の手順か、動いている環境の弱点を含む指摘は、重大度によらず、直るまで公開の場に書きません。公開の場は、issue、PR（タイトル・本文・コメント・レビューのコメント）、Discussions、ブランチ名、コミットメッセージです。レビューで見つけたものも、その場で直せるものも、公開の PR ではなく次の手順で扱います。

1. このリポジトリの Security Advisory の下書きに書きます（外部からの報告は、届いた advisory をそのまま使います）
2. その advisory の一時的な private fork で直し、PR を 1 本にまとめます
   - private fork では CI が動かず、ブランチの保護も効きません。マージの前に、`.github/workflows/ci.yml` と同じ検査を手元で流します（`pnpm typecheck`、`pnpm check:config`、Firestore の emulator を使うテストを含めた `packages/shared/scripts/firestore-emulator.sh pnpm test`、`terraform fmt -check -recursive infra`、`terraform -chdir=infra init -backend=false -lockfile=readonly` と `validate`）
   - 報告者は advisory の共同作業者になり、private fork に書き込めます。検査はコードを実行するので、流すのは差分を全て読んだコミットだけにし、ホームディレクトリの GCP と GitHub の認証情報が見えない環境（認証を持たない別の OS ユーザーか、ホームをマウントしないコンテナ）で流します。環境変数を外しただけのシェルでは、同じユーザーの権限で動くコードが `~/.config/gcloud` やキーチェーンを読めるので足りません。報告者のコミットが依存（`package.json`・`pnpm-lock.yaml`・`.npmrc`・`infra/.terraform.lock.hcl`）を変えるときは、差分を読んでも依存の中身は見えないので、メンテナーが自分で書き直したコミットだけを流します。読んだコミットの SHA を控えておきます
   - ブランチ名、コミットメッセージ、PR のタイトルと本文、コードのコメント、テスト名には修正の内容だけを書き、攻撃の手順と、動いている環境を特定できる情報（サイト・顧客の名前や URL、プロジェクト ID、サービスアカウント・バケットの名前など）を書きません。マージすると公開の履歴に入るためです
3. 運用する組織の private な複製に入れてデプロイします。デプロイ担当を advisory の共同作業者に足し（共同作業者は advisory と private fork を見られるので、足すのはデプロイに要る人だけにします）、private fork を複製の remote に登録せず、`git fetch <private fork の URL> <ブランチ>` で取って cherry-pick した PR を、複製でレビューしてマージします。取るのは 2 で控えた SHA で、`FETCH_HEAD` がそれと同じであることを確かめます。差分は `git diff origin/main...FETCH_HEAD` で読み、`docs/runbook.md` 6 章「upstream を取り込む」と同じ点（`.github/` や依存の変更など）を確かめます
4. advisory のページで修正の PR の head が 2 で控えた SHA と同じであることを確かめ（違えば、増えたコミットを読み、2 から流し直します）、`main` にマージしてから、advisory を公開します。公開すると一時的な private fork が消えるので、マージを先にします。それまでのあいだ、複製の main には upstream に無い修正が入っています。次に複製へ upstream を取り込むときは同じ変更が重なるので、競合したら、複製に入れた修正（複製のレビューで足した手直しを含む）が upstream の修正に全て含まれることを確かめてから、upstream の側を採ります。含まれないものは、手直しを upstream に出すか、複製に残します

`main` へのマージを複製へのデプロイの後にするのは、このリポジトリが公開で、デプロイが済むまでのあいだ、動いている環境への攻撃の手順を公開することになるためです。

## In English

Please do not report security vulnerabilities through public issues, pull requests, or discussions. Use "Report a vulnerability" on this repository's "Security" (or "Security and quality") tab, which uses GitHub private vulnerability reporting. Only you, the repository administrators, and anyone they add as a collaborator to fix it can see the report. If the button is not available, open an issue asking for a contact, without any details. Include the impact, steps to reproduce, and the commit you tested. We cover the latest commit on `main`. We cannot promise a response time, and we will agree on the disclosure timing with you.
