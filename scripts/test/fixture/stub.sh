#!/usr/bin/env bash
# deploy.sh と build-base.sh のテスト用のスタブ。名前（git・gcloud・docker・terraform・pnpm・uuidgen・node）ごとに、
# 呼ばれた引数を $STUB_LOG に 1 行で残し、STUB_* の環境変数で決めた結果を返す
cmd=$(basename "$0")
echo "$cmd $*" >>"$STUB_LOG"
digest() { printf 'sha256:%064d' "$1"; }

# vg-tf-admin を借りずに GCP を呼んでいれば、ここで気づけるようにする（ロックの持ち主を読む gcloud config get account だけは借りる前）
sa=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
if [[ ($cmd == gcloud && "$*" != "config get account") || $cmd == node ]] && [[ ${CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT:-} != "$sa" ]]; then
  echo "ERROR: vg-tf-admin を借りていません" >&2
  exit 1
fi
if [[ $cmd == terraform && ${GOOGLE_IMPERSONATE_SERVICE_ACCOUNT:-} != "$sa" ]]; then
  echo "ERROR: vg-tf-admin を借りていません" >&2
  exit 1
fi

case $cmd in
  git)
    case $1 in
      rev-parse) [[ $2 == HEAD || $2 == --short=12 ]] && echo "${STUB_HEAD:-c0ffee}" || echo c0ffee ;;
      status) printf '%s' "${STUB_DIRTY:-}" ;;
      ls-files)
        [[ -z ${STUB_LS_FILES_FAIL:-} ]] || exit 128
        [[ $2 != -v || -z ${STUB_LS_FILES_V_FAIL:-} ]] || exit 128
        if [[ $2 == -v ]]; then printf '%s' "${STUB_FLAGGED:-}"; else printf '%s' "${STUB_UNTRACKED:-}" | tr '\n' '\0'; fi
        ;;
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
    # STUB_LOCK_LOST_AT 回目以降の show は、別の人が取り直したロックを返す
    lock_token=${STUB_LOCK_TOKEN:-abcdef-0001}
    if [[ $sub == show && -n ${STUB_LOCK_LOST_AT:-} ]] && (($(grep -c ' show$' "$STUB_LOG") >= STUB_LOCK_LOST_AT)); then lock_token=someone-else; fi
    [[ $sub == show && ${!var:-0} == 0 ]] && printf '持ち主: other@example.com  取得時刻: 2026-12-06T10:00:00Z  token: %s\n2026-12-06T10:00:01.123Z\n' "$lock_token"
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
        [[ -z ${STUB_ACTIVE_ERROR:-} ]] || {
          echo "ERROR: (gcloud.storage.objects.describe) HTTPError 403: permission denied" >&2
          exit 1
        }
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
      "storage cp "*/sites/active) exit "${STUB_CP_ACTIVE_RC:-0}" ;;
      "run jobs list "*) printf 'vg-ops\nvg-ingest\nvg-cap-a\nvg-cap-gone\n' ;;
      "run services describe "*)
        echo "{\"spec\":{\"template\":{\"spec\":{\"containers\":[{\"image\":\"r/vg-web@$(digest 4)\"}]}}},\"status\":{\"conditions\":[{\"type\":\"Ready\",\"status\":\"${STUB_WEB_READY:-True}\"}],\"latestReadyRevisionName\":\"r2\",\"latestCreatedRevisionName\":\"${STUB_WEB_CREATED:-r2}\",\"traffic\":[{\"latestRevision\":true,\"percent\":${STUB_WEB_PERCENT:-100}}]}}"
        ;;
      "run jobs describe "*) echo "{\"spec\":{\"template\":{\"spec\":{\"template\":{\"spec\":{\"containers\":[{\"image\":\"r/vg-capture@$(digest 3)\"}]}}}}}}" ;;
      "run jobs execute "*) exit "${STUB_SELF_CHECK_RC:-0}" ;;
    esac
    ;;
esac
exit 0
