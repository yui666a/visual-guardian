# セキュリティの報告（Security policy）

## 脆弱性を見つけたとき

公開の issue・Pull Request・Discussions には書かず、このリポジトリの Security のタブの「Report a vulnerability」（GitHub の Private vulnerability reporting）から送ってください。報告はメンテナーにだけ届き、直るまで公開しません。

書いてほしいこと:

- 影響（何が読める・書ける・止められるか）
- 再現の手順と、確かめたコミット
- 分かれば、直し方の案

対象は `main` の最新のコミットです。返答や修正の期限は約束できませんが、受け取った報告はすべて確かめます。

## メンテナーの扱い

攻撃の手順か、動いている環境の弱点を含む指摘は、重大度によらず、直るまで公開の場（issue、Pull Request の本文とコメント、コミットメッセージ）に書きません。レビューで見つけて、その場で直さないものも同じです。

1. このリポジトリの Security Advisory の下書きに置きます（外部からの報告は、届いた時点で下書きになります）
2. その advisory の一時的な private fork で直します
3. 運用する組織の private な複製に取り込んでデプロイします（`docs/runbook.md` 6 章「運用する組織の複製」）
4. advisory を公開し、修正を `main` にマージします

先に `main` へ出さないのは、このリポジトリが公開で、複製へのデプロイが済むまでのあいだ、動いている環境への攻撃の手順を公開することになるためです。

## In English

Please do not report security vulnerabilities through public issues, pull requests, or discussions. Use "Report a vulnerability" on this repository's Security tab (GitHub private vulnerability reporting) instead. Include the impact, steps to reproduce, and the commit you tested. We cover the latest commit on `main`. We cannot promise a response time, but we read every report.
