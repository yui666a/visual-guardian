#!/bin/sh
# 使い方: packages/shared/scripts/firestore-emulator.sh <コマンド...>（例: pnpm test。Docker が要る）
# イメージのダイジェストを ci.yml から読むのは、CI の services と手元で同じ emulator を使い、値を 1 か所に保つため
set -eu
root=$(cd "$(dirname "$0")/../../.." && pwd)
image=$(sed -n 's/^ *image: *\(gcr\.io\/google\.com\/cloudsdktool\/google-cloud-cli@sha256:[0-9a-f]*\).*/\1/p' "$root/.github/workflows/ci.yml")
[ -n "$image" ] || { echo "ci.yml に emulator のイメージが見つかりません" >&2; exit 1; }
id=$(docker run --rm -d -p 127.0.0.1::8080 "$image" gcloud emulators firestore start --host-port=0.0.0.0:8080)
trap 'docker stop "$id" >/dev/null' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
port=$(docker port "$id" 8080/tcp | sed -n 's/^127\.0\.0\.1:\([0-9]*\)$/\1/p' | head -1)
[ -n "$port" ] || { echo "emulator のポートを取得できません" >&2; exit 1; }
i=0
until curl -sf --max-time 2 "http://127.0.0.1:$port/" >/dev/null; do
  i=$((i + 1))
  [ "$i" -le 60 ] || { echo "emulator が 60 回試しても応答しません" >&2; docker logs "$id" >&2 || true; exit 1; }
  sleep 1
done
FIRESTORE_EMULATOR_HOST="127.0.0.1:$port" "$@"
