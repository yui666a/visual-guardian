#!/usr/bin/env bash
# deploy.sh・build-base.sh・push-image.sh のテスト用のスタブ。名前（git・gcloud・docker・crane・terraform・pnpm・uuidgen・node）ごとに、
# 呼ばれた引数を $STUB_LOG に 1 行で残し、STUB_* の環境変数で決めた結果を返す
cmd=$(basename "$0")
echo "$cmd $*" >>"$STUB_LOG"
digest() { printf 'sha256:%064d' "$1"; }

# vg-tf-admin を借りずに GCP を呼んでいれば、ここで気づけるようにする。借りずに呼んでよいのは、手元の設定を読む gcloud config get と、
# Terraform に渡す本人の token を取る gcloud auth print-access-token だけ
sa=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
if [[ $cmd == gcloud && ${CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT:-} != "$sa" ]]; then
  case "$*" in
    "auth print-access-token")
      printf '%s\n' "${STUB_USER_TOKEN-user-token}"
      exit "${STUB_USER_TOKEN_RC:-0}"
      ;;
    "config get account") echo dev@example.com && exit 0 ;;
    "config get auth/"*)
      # 実物と同じく、対応する環境変数があればその値を返す（env -u の付け忘れで止まるように）
      name=$(echo "${3#auth/}" | tr '[:lower:]' '[:upper:]')
      env_name=CLOUDSDK_AUTH_$name
      stub_name=STUB_GCLOUD_AUTH_$name
      value=${!env_name:-${!stub_name:-}}
      [[ -z $value ]] || echo "$value"
      [[ -n $value ]] || echo "(unset)" >&2
      exit "${STUB_GCLOUD_CONFIG_GET_RC:-0}"
      ;;
  esac
fi
if [[ $cmd == gcloud || $cmd == node ]] && [[ ${CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT:-} != "$sa" ]]; then
  echo "ERROR: vg-tf-admin を借りていません" >&2
  exit 1
fi
if [[ $cmd == terraform && ${GOOGLE_IMPERSONATE_SERVICE_ACCOUNT:-} != "$sa" ]]; then
  echo "ERROR: vg-tf-admin を借りていません" >&2
  exit 1
fi
if [[ $cmd == terraform && ${GOOGLE_OAUTH_ACCESS_TOKEN:-} != user-token ]]; then
  echo "ERROR: 本人の token が渡されていません" >&2
  exit 1
fi
# 本人の token は terraform にだけ渡す（export すると、ほかのコマンドに古い token が残る）
if [[ $cmd != terraform && ${GOOGLE_OAUTH_ACCESS_TOKEN:-} == user-token ]]; then
  echo "ERROR: 本人の token が terraform の外に漏れています" >&2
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
    [[ -n $sites ]] || sites='{"sources":[],"sites":[{"id":"a","slot":"s01"}],"mattermostUsers":{},"retired":[]}'
    [[ "$*" == "vg config "*" --out "* ]] && echo "$sites" >"${!#}"
    [[ -z ${STUB_PNPM_OUT:-} ]] || printf '%s\n' "$STUB_PNPM_OUT"
    exit "${STUB_PNPM_RC:-0}"
    ;;
  docker)
    [[ $1 == build ]] && exit "${STUB_DOCKER_BUILD_RC:-0}"
    # registry へは、借りた vg-tf-admin の token でログインする
    [[ $1 == login && $(cat) != access-token ]] && exit 1
    [[ $1 == info && -n ${STUB_DOCKER_INFO_FAIL:-} ]] && exit 1
    [[ $1 == info ]] && echo "${STUB_DOCKER_OS:-}"
    [[ $1 == save && $2 == -o ]] && : >"$3"
    exit 0
    ;;
  crane)
    # 実物と同じく、docker save が書いた tar を読めなければ失敗する
    [[ $1 == push && -f $2 && -n ${3:-} ]] || exit 1
    exit "${STUB_CRANE_RC:-0}"
    ;;
  terraform)
    [[ "$*" == *" apply "* ]] && exit "${STUB_APPLY_RC:-0}"
    if [[ "$*" == *" show -json "* ]]; then
      for s in ops ${STUB_PLANNED_SLOTS-s01 s02}; do
        n=vg-$s
        [[ $s == ops ]] || n=vg-cap-$s
        printf '{"type":"google_cloud_run_v2_job","values":{"name":"%s"}}\n' "$n"
      done | jq -s --argjson changes "${STUB_CHANGES:-[]}" '{planned_values: {root_module: {resources: .}}} + if $changes == null then {} else {resource_changes: $changes} end'
    fi
    exit 0
    ;;
  node)
    sub=$3
    var=STUB_FS_$(echo "$sub" | tr '[:lower:]-' '[:upper:]_')
    # STUB_LOCK_LOST_AT 回目以降の show は、別の人が取り直したロックを返す
    lock_token=${STUB_LOCK_TOKEN:-abcdef-0001}
    if [[ $sub == show && -n ${STUB_LOCK_LOST_AT:-} ]] && (($(grep -c ' show$' "$STUB_LOG") >= STUB_LOCK_LOST_AT)); then lock_token=someone-else; fi
    [[ $sub == show && ${!var:-0} == 0 ]] && printf '持ち主: other@example.com  取得時刻: 2026-12-06T10:00:00Z  token: %s\n2026-12-06T10:00:01.123Z\n' "$lock_token"
    [[ $sub != active-slots ]] || printf '%s\n' ${STUB_RUN_SLOTS:-}
    exit "${!var:-0}"
    ;;
  gcloud)
    # 既定のプロジェクトに頼っていれば、ここで気づけるようにする
    if [[ $1 == run && ${CLOUDSDK_CORE_PROJECT:-} != vg-example-123456 ]]; then
      echo "ERROR: project が指定されていません" >&2
      exit 1
    fi
    case "$*" in
      "auth print-access-token") echo access-token ;;
      "secrets list "*)
        [[ -z ${STUB_SECRETS_RC:-} ]] || exit "$STUB_SECRETS_RC"
        printf '%s\n' ${STUB_SECRETS:-}
        ;;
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
      # 切り替えを試した後は STUB_ACTIVE_AFTER を返す（書けたのに、応答だけが失敗したとき）
      "storage cat "*/sites/active)
        [[ -n ${STUB_ACTIVE:-}${STUB_ACTIVE_AFTER:-} ]] || {
          echo "ERROR: (gcloud.storage.cat) The following URLs matched no objects or files" >&2
          exit 1
        }
        [[ ${STUB_ACTIVE_AFTER:-} != unreadable ]] || ! grep -q '^gcloud storage cp .*/sites/active$' "$STUB_LOG" || exit 1
        if grep -q '^gcloud storage cp .*/sites/active$' "$STUB_LOG"; then echo "${STUB_ACTIVE_AFTER-$STUB_ACTIVE}"; else echo "$STUB_ACTIVE"; fi
        ;;
      "storage cat "*/sites/broken.json) printf 'x\nFAKE\n' ;;
      "storage cat "*)
        current=${STUB_CURRENT:-}
        [[ $current != missing ]] || {
          echo "ERROR: (gcloud.storage.cat) The following URLs matched no objects or files" >&2
          exit 1
        }
        [[ -n $current ]] || current='{"sources":[],"sites":[{"id":"a","slot":"s01"},{"id":"gone","slot":"s02"}],"mattermostUsers":{},"retired":[]}'
        echo "$current"
        ;;
      # 実物と同じ形（大きさ・作成時刻・URL と、最後の合計の行）。STUB_GENERATIONS は新しい順
      "storage ls -l "*)
        i=59
        set -f
        for g in ${STUB_GENERATIONS:-}; do
          printf '      1234  2026-12-06T10:%02d:00Z  gs://vg-example-123456-config/sites/%s.json\n' "$i" "$g"
          i=$((i - 1))
        done | sort -k3
        [[ -z ${STUB_ODD_OBJECT:-} ]] || printf '      1234  2026-12-06T09:00:00Z  gs://vg-example-123456-config/sites/%s\n' "$STUB_ODD_OBJECT"
        echo "TOTAL: 3 objects, 3702 bytes (3.62kiB)"
        ;;
      "storage ls "*)
        [[ -z ${STUB_LS_ERROR:-} ]] || {
          echo "ERROR: (gcloud.storage.ls) HTTPError 503: unavailable" >&2
          exit 1
        }
        [[ -n ${STUB_GENERATIONS:-} ]] || {
          echo "ERROR: (gcloud.storage.ls) One or more URLs matched no objects." >&2
          exit 1
        }
        printf 'gs://vg-example-123456-config/sites/%s.json\n' $STUB_GENERATIONS
        ;;
      "storage rm "*) exit "${STUB_RM_RC:-0}" ;;
      "storage cp "*/sites/active) exit "${STUB_CP_ACTIVE_RC:-0}" ;;
      "run jobs list "*) printf '%s\n' vg-ops vg-ingest ${STUB_CAP_JOBS-vg-cap-s01 vg-cap-s02} ;;
      "run services describe "*)
        echo "{\"spec\":{\"template\":{\"spec\":{\"containers\":[{\"image\":\"r/vg-web@$(digest 4)\"}]}}},\"status\":{\"conditions\":[{\"type\":\"Ready\",\"status\":\"${STUB_WEB_READY:-True}\"}],\"latestReadyRevisionName\":\"r2\",\"latestCreatedRevisionName\":\"${STUB_WEB_CREATED:-r2}\",\"traffic\":[{\"latestRevision\":true,\"percent\":${STUB_WEB_PERCENT:-100}}]}}"
        ;;
      "run jobs describe "*)
        [[ -z ${STUB_DESCRIBE_ERROR:-} ]] || exit 1
        echo "{\"spec\":{\"template\":{\"spec\":{\"template\":{\"spec\":{\"containers\":[{\"image\":\"r/vg-capture@$(digest 3)\",\"env\":[{\"name\":\"${STUB_OPS_ENV-VG_CAPTURE_SLOTS}\",\"value\":\"x\"}]}]}}}}}}"
        ;;
      "run jobs execute "*) exit "${STUB_SELF_CHECK_RC:-0}" ;;
    esac
    ;;
esac
exit 0
