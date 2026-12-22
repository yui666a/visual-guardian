#!/usr/bin/env bash
# 撮影ジョブのベースイメージを作り直す（docs/implementation-plan.md 10.3、docs/runbook.md）。月 1 回の基盤の更新のときだけ使う。
# 出力したダイジェストを packages/capture/Dockerfile の ARG BASE_DIGEST に書く PR を出し、マージの後に scripts/deploy.sh でデプロイする。
# デプロイのロックを取らないのは、イメージを置くだけで、どの Job も参照を変えないため
set -euo pipefail

die() {
  echo "build-base.sh: $*" >&2
  exit 1
}
(($# == 0)) || die "引数はありません"

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

# infra/main.tf の local.region と同じ値
region=asia-northeast1
registry_host=$region-docker.pkg.dev

[[ -f infra/terraform.tfvars ]] || die "infra/terraform.tfvars がありません（docs/runbook.md の 1 章）"
project=$(sed -nE 's/^[[:space:]]*project_id[[:space:]]*=[[:space:]]*"([a-z][a-z0-9-]{4,28}[a-z0-9])"[[:space:]]*$/\1/p' infra/terraform.tfvars | head -1)
[[ -n $project ]] || die "infra/terraform.tfvars の project_id を読めません"
registry=$registry_host/$project/vg

# レビューを経ていない Dockerfile.base から作ったイメージを撮影ジョブに入れないよう、main の最新だけから作り、タグにコミットを残す
git fetch -q origin main
[[ $(git rev-parse HEAD) == "$(git rev-parse origin/main)" ]] || die "HEAD が origin/main と一致しません。main の最新を取ってから実行してください"
[[ -z $(git status --porcelain) ]] || die "未コミットか未追跡のファイルがあります"
commit=$(git rev-parse --short=12 HEAD)

export CLOUDSDK_CORE_PROJECT=$project
export CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT=vg-tf-admin@$project.iam.gserviceaccount.com

trap 'docker logout "https://$registry_host" >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT TERM
trap 'exit 129' HUP

# ビルドの前に確かめるのは、長いビルドの後に push で止まらないため
"$root/scripts/push-image.sh" --check

tag=$registry/vg-capture-base:$(date -u +%Y%m%d-%H%M%S)-$commit
gcloud auth print-access-token | docker login -u oauth2accesstoken --password-stdin "https://$registry_host"
docker build --platform linux/amd64 -f packages/capture/Dockerfile.base -t "$tag" .
"$root/scripts/push-image.sh" "$tag"
digest=$(gcloud artifacts docker images describe "$tag" --format='value(image_summary.digest)')
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || die "ダイジェストを読めません: $digest"

echo "ベースイメージ: $tag"
echo "packages/capture/Dockerfile の ARG BASE_DIGEST の行をこれに替える:"
echo "ARG BASE_DIGEST=$digest"
