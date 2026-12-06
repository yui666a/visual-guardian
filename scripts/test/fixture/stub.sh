#!/usr/bin/env bash
# deploy.sh と build-base.sh のテスト用のスタブ。名前（git・gcloud・docker・terraform・pnpm・uuidgen・node）ごとに、
# 呼ばれた引数を $STUB_LOG に 1 行で残し、STUB_* の環境変数で決めた結果を返す
cmd=$(basename "$0")
echo "$cmd $*" >>"$STUB_LOG"
digest() { printf 'sha256:%064d' "$1"; }

case $cmd in
  git)
    case $1 in
      rev-parse) [[ $2 == HEAD || $2 == --short=12 ]] && echo "${STUB_HEAD:-c0ffee}" || echo c0ffee ;;
      status) printf '%s' "${STUB_DIRTY:-}" ;;
    esac
    ;;
  uuidgen) echo ABCDEF-0001 ;;
  pnpm)
    sites=${STUB_SITES:-}
    [[ -n $sites ]] || sites='{"sites":[{"id":"a"}],"mattermostUsers":{}}'
    [[ "$*" == "vg config build --out "* ]] && echo "$sites" >"${!#}"
    exit "${STUB_PNPM_RC:-0}"
    ;;
  docker)
    [[ $1 == build ]] && exit "${STUB_DOCKER_BUILD_RC:-0}"
    [[ $1 == login ]] && cat >/dev/null
    exit 0
    ;;
  terraform)
    [[ "$*" == *" apply "* ]] && exit "${STUB_APPLY_RC:-0}"
    exit 0
    ;;
  node)
    sub=$3
    var=STUB_FS_$(echo "$sub" | tr '[:lower:]-' '[:upper:]_')
    [[ $sub == show && ${!var:-0} == 0 ]] && printf '持ち主: other@example.com  取得時刻: 2026-12-06T10:00:00Z  token: %s\n2026-12-06T10:00:01.123Z\n' "${STUB_LOCK_TOKEN:-abcdef-0001}"
    exit "${!var:-0}"
    ;;
  gcloud)
    # 既定のプロジェクトに頼っていれば、ここで気づけるようにする
    if [[ $1 == run && ${CLOUDSDK_CORE_PROJECT:-} != vg-example-123456 ]]; then
      echo "ERROR: project が指定されていません" >&2
      exit 1
    fi
    case "$*" in
      "config get account") echo dev@example.com ;;
      "auth print-access-token") echo access-token ;;
      "artifacts docker images describe "*vg-capture*) digest 1 ;;
      "artifacts docker images describe "*) digest 2 ;;
      "storage objects describe "*)
        [[ -n ${STUB_ACTIVE:-} ]] || {
          echo "ERROR: (gcloud.storage.objects.describe) gs://p-config/sites/active not found: 404." >&2
          exit 1
        }
        # 呼ばれるたびに STUB_ACTIVE_GENERATIONS の次の値を返す（読み直したかを確かめるため）
        n=$(grep -c '^gcloud storage objects describe' "$STUB_LOG")
        read -ra gens <<<"${STUB_ACTIVE_GENERATIONS:-7}"
        echo "${gens[$((n - 1))]:-${gens[${#gens[@]} - 1]}}"
        ;;
      "storage cat "*/sites/active) echo "$STUB_ACTIVE" ;;
      "storage cat "*) echo '{"sites":[{"id":"a"},{"id":"gone"}],"mattermostUsers":{}}' ;;
      "storage ls "*) for g in ${STUB_GENERATIONS:-}; do echo "gs://vg-example-123456-config/sites/$g.json"; done ;;
      "storage rm "*) exit "${STUB_RM_RC:-0}" ;;
      "run services describe "*)
        echo "{\"spec\":{\"template\":{\"spec\":{\"containers\":[{\"image\":\"r/vg-web@$(digest 4)\"}]}}},\"status\":{\"conditions\":[{\"type\":\"Ready\",\"status\":\"${STUB_WEB_READY:-True}\"}],\"latestReadyRevisionName\":\"r2\",\"latestCreatedRevisionName\":\"${STUB_WEB_CREATED:-r2}\",\"traffic\":[{\"latestRevision\":true,\"percent\":${STUB_WEB_PERCENT:-100}}]}}"
        ;;
      "run jobs describe "*) echo "{\"spec\":{\"template\":{\"spec\":{\"template\":{\"spec\":{\"containers\":[{\"image\":\"r/vg-capture@$(digest 3)\"}]}}}}}}" ;;
      "run jobs execute "*) exit "${STUB_SELF_CHECK_RC:-0}" ;;
    esac
    ;;
esac
exit 0
