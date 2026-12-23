#!/bin/sh
# 使い方: local/build.sh（Docker が要る。ベースのイメージは 2.6 GB ある）
# compose の build に任せないのは、プロジェクトの外のファイル（CA）を secret に渡すと権限の確認で止まり、ベースを先に作る順序も compose が解決しないため
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
docker build -f "$root/packages/capture/Dockerfile.base" -t vg-capture-base:local "$root/packages/capture"
# TLS を中継する CA の下でビルドするときだけ、その CA を secret で渡す（packages/capture/Dockerfile と同じ）
set --
[ -z "${NODE_EXTRA_CA_CERTS:-}" ] || set -- --secret "id=ca,src=$NODE_EXTRA_CA_CERTS"
docker build -f "$root/local/Dockerfile" "$@" -t vg-local:dev "$root"
