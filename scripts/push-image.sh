#!/usr/bin/env bash
# イメージを Artifact Registry へ push する（scripts/deploy.sh・build-base.sh から呼ぶ）。
#   scripts/push-image.sh <参照>   push する。docker login は呼ぶ側が済ませておく
#   scripts/push-image.sh --check  push に要るコマンドが揃っているかだけを確かめる（ロックやビルドの前に流す）
# OrbStack の Docker では docker push を使わない。大きなレイヤーが digest invalid で拒まれ、再試行しても通らないため。
# 代わりに docker save した tar を、ホストの crane で送る（crane は docker の設定の認証情報を読む）
set -euo pipefail

die() {
  echo "push-image.sh: $*" >&2
  exit 1
}

orbstack() { [[ $(docker info --format '{{.OperatingSystem}}' 2>/dev/null) == OrbStack ]]; }

(($# == 1)) || die "使い方: scripts/push-image.sh <参照> | --check"

if [[ $1 == --check ]]; then
  if orbstack && ! command -v crane >/dev/null; then
    die "OrbStack の Docker からの push には crane が要ります。brew install crane で入れてください（docs/runbook.md の「1. 端末の準備」）"
  fi
  exit 0
fi

ref=$1
if ! orbstack; then
  docker push "$ref"
  exit 0
fi

command -v crane >/dev/null || die "crane がありません。brew install crane で入れてください"
# crane push は標準入力を読まないので、tar を一時ディレクトリに書く
# ponytail: containerd の image store のエンジンでは docker save が複数のプラットフォームを含みうる。そのときは crane push --platform linux/amd64 を足す
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
docker save -o "$tmp/image.tar" "$ref"
crane push "$tmp/image.tar" "$ref"
