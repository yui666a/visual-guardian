#!/usr/bin/env bash
# 本システムのデプロイ（docs/implementation-plan.md 10.2、docs/runbook.md）。デプロイ担当が手元で実行する。
#   scripts/deploy.sh                 イメージのビルド、設定の新しい世代、terraform apply、設定の切り替え
#   scripts/deploy.sh --config-only   設定の新しい世代と切り替えだけ
#   scripts/deploy.sh --infra-only    今のイメージのまま terraform apply だけ（設定を検証してサイトの差を出し、実行中の run が終わるまで最大 60 分待つ）
#   scripts/deploy.sh --unlock        外れ損ねたデプロイのロックを、持ち主と取得時刻を確かめてから外す
#   --force                           実行中の run や組にできる「前」があっても、一覧を出して続ける（通常と --config-only だけ）
set -euo pipefail

die() {
  echo "deploy.sh: $*" >&2
  exit 1
}
usage() {
  echo "使い方: scripts/deploy.sh [--config-only | --infra-only | --unlock] [--force]" >&2
  exit 64
}

mode=full
force=0
for arg in "$@"; do
  case $arg in
    --config-only | --infra-only | --unlock)
      [[ $mode == full ]] || usage
      mode=${arg#--}
      ;;
    --force) force=1 ;;
    *) usage ;;
  esac
done
if ((force)) && [[ $mode == infra-only || $mode == unlock ]]; then usage; fi

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

# infra/main.tf の local.region と同じ値
region=asia-northeast1
registry_host=$region-docker.pkg.dev

[[ -f infra/terraform.tfvars ]] || die "infra/terraform.tfvars がありません（docs/runbook.md の 1 章）"
project=$(sed -nE 's/^[[:space:]]*project_id[[:space:]]*=[[:space:]]*"([a-z][a-z0-9-]{4,28}[a-z0-9])"[[:space:]]*$/\1/p' infra/terraform.tfvars | head -1)
[[ -n $project ]] || die "infra/terraform.tfvars の project_id を読めません"
config_bucket=gs://$project-config
registry=$registry_host/$project/vg

# 借りる前に読むのは、ロックの持ち主を vg-tf-admin ではなく本人にするため
holder=$(gcloud config get account 2>/dev/null)
[[ -n $holder ]] || die "gcloud auth login を済ませてください"
# Terraform には、この本人の token を渡して vg-tf-admin を借りる（下の tf）。gcloud が account と別の主体の token を返す設定があると、
# ロックの持ち主と借りた主体が食い違うので止める。設定のプロパティは env -u で外れないので、環境変数とは別に読む
for name in CLOUDSDK_AUTH_ACCESS_TOKEN_FILE CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE; do
  [[ -z ${!name:-} ]] || die "環境変数 $name があります。gcloud が gcloud auth login のアカウントと別の token を使うので、unset してから実行してください"
done
for property in auth/impersonate_service_account auth/access_token_file auth/credential_file_override; do
  value=$(env -u CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT -u CLOUDSDK_AUTH_ACCESS_TOKEN_FILE -u CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE gcloud config get "$property" 2>/dev/null) ||
    die "gcloud の設定 $property を読めません"
  [[ -z $value ]] || die "gcloud の設定に $property があります。gcloud が gcloud auth login のアカウントと別の token を使うので、gcloud config unset $property してから実行してください"
done

# コマンドごとにフラグを付けると、付け忘れた 1 つが本人の権限や gcloud の既定のプロジェクトで動くので、環境変数で全てに渡す
export CLOUDSDK_CORE_PROJECT=$project
export CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT=vg-tf-admin@$project.iam.gserviceaccount.com
export GOOGLE_IMPERSONATE_SERVICE_ACCOUNT=$CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT

fs() { node "$root/scripts/deploy-firestore.ts" "$project" "$@"; }

# 借りた後の token（CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT の効いた gcloud の token）を渡さないのは、backend が vg-tf-admin で
# vg-tf-admin を借りようとして 403 になるため。ADC に任せないのは、ADC が gcloud と別のアカウントでも、イメージの push と設定の配置まで進んでから止まるため。
# 1 回だけ取らないのは、token が 1 時間で切れ、plan の後の確認や --infra-only の待ちを挟むため
# 変数を token にしないのは、bash の local は呼ばれた先にも見え、ここで die すると EXIT の trap がロックの token の代わりにこれを読み、ロックを外さないため
tf() {
  local access_token
  access_token=$(env -u CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT gcloud auth print-access-token) && [[ -n $access_token ]] ||
    die "gcloud の token を取れません。gcloud auth login を済ませてから実行してください"
  GOOGLE_OAUTH_ACCESS_TOKEN=$access_token terraform -chdir=infra "$@"
}

# 待ち続けないのは、席を外した間もロックを持ち続け、毎日の見守り（3:00）まで撮影を断り続けるため
confirm() {
  local answer=
  echo "$1 よければ 30 分以内に yes と入力してください:" >&2
  read -r -t 1800 answer || echo "（入力が無いので打ち切りました）" >&2
  [[ $answer == yes ]]
}

if [[ $mode == unlock ]]; then
  set +e
  shown=$(fs show)
  rc=$?
  set -e
  case $rc in
    0) ;;
    3)
      echo "$shown"
      exit 0
      ;;
    *) die "ロックを読めませんでした" ;;
  esac
  echo "$shown" | sed '$d'
  update_time=$(echo "$shown" | tail -1)
  confirm "このロックを外します。持ち主のデプロイが動いていないことを確かめましたか。" || die "外しませんでした"
  set +e
  fs delete-if "$update_time"
  rc=$?
  set -e
  case $rc in
    0) echo "ロックを外しました。" ;;
    6) die "ロックが読んだ後に変わったので、外しませんでした" ;;
    *) die "ロックを外せませんでした" ;;
  esac
  exit 0
fi

# --- 1. 作業ツリーが main の最新と一致するか ---
# シェルに残った git の環境変数を止めるのは、下の確認が別のリポジトリや index を調べ、ビルドだけがこの作業ツリーの設定を読むため
git_env=$(env | sed -nE 's/^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_COMMON_DIR|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT)=.*/\1/p' | tr '\n' ' ')
[[ -z $git_env ]] || die "環境変数 ${git_env}があります。git が別のリポジトリを調べるので、unset してから実行してください"
git fetch -q origin main
[[ $(git rev-parse HEAD) == "$(git rev-parse origin/main)" ]] || die "HEAD が origin/main と一致しません。main の最新を取ってから実行してください"
[[ -z $(git status --porcelain --untracked-files=all) ]] || die "未コミットか未追跡のファイルがあります（infra/*_override.tf を含む）"
# git status に頼らないのは、端末のグローバルの ignore が override や tfvars を隠すことがあるため
extra=()
for f in infra/*.auto.tfvars infra/*.auto.tfvars.json infra/terraform.tfvars.json infra/override.tf infra/*_override.tf infra/override.tf.json infra/*_override.tf.json; do
  [[ ! -e $f ]] || extra+=("$f")
done
((${#extra[@]} == 0)) || die "${extra[*]} があります。Terraform だけが読むので、消してから実行してください"
# 同じ理由で、シェルに残った Terraform の環境変数（別の workspace・state・変数・引数・backend だけが借りる SA を読ませる）も止める
tf_env=$(env | sed -nE 's/^(TF_VAR_[^=]*|TF_CLI_ARGS[^=]*|TF_WORKSPACE|TF_DATA_DIR|TF_CLI_CONFIG_FILE|GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT)=.*/\1/p' | tr '\n' ' ')
[[ -z $tf_env ]] || die "環境変数 ${tf_env}があります。Terraform だけが読むので、unset してから実行してください"
# 上の git status で済ませないのは、無視されたファイルを出さず、git add -f を付け忘れたサイト設定や古い clone に残った設定がレビューを経ずにデプロイされるため。
# 無視されたものに絞らないのは、どの除外の規則（端末のグローバルの ignore を含む）で隠れたかに左右されないため。
# -z にするのは、特殊な文字の名前が引用符でくくられて拡張子の grep をすり抜けないため。glob の pathspec にしないのは、GIT_*_PATHSPECS で * の意味が変わるため
untracked=$(git ls-files -z --others -- config/ | tr '\0' '\n' | { LC_ALL=C grep -E '\.ya?ml$' || [[ $? == 1 ]]; })
[[ -z $untracked ]] || die "git で追跡していない設定ファイルがあります: ${untracked//$'\n'/ }
運用する組織の複製で git add -f して PR でレビューしてから実行してください（docs/runbook.md の「運用する組織の複製」）"
# 同じ理由で、git status が手元の変更を出さなくなる印（skip-worktree・assume-unchanged）の付いたファイルも止める。
# config/ に絞らないのは、infra/ や scripts/ の手元の変更もレビューを経ずに apply・ビルドされるため
flagged=$(git ls-files -v | { LC_ALL=C grep -E '^([a-z]|S) ' || [[ $? == 1 ]]; })
[[ -z $flagged ]] || die "skip-worktree か assume-unchanged の付いたファイルがあります: ${flagged//$'\n'/ }
git update-index --no-skip-worktree --no-assume-unchanged で外し、変更は PR でレビューしてから実行してください"
tmp=$(mktemp -d)
token=
docker_logged_in=0
finish() {
  local rc=$?
  # 解放の途中の 2 回目の Ctrl-C で、ロックを残したまま案内も出さずに終わらないため
  trap '' INT TERM HUP
  if ((docker_logged_in)); then docker logout "https://$registry_host" >/dev/null 2>&1 || true; fi
  if [[ -n $token ]] && ! fs release "$token"; then
    echo "deploy.sh: ロックが残りました。scripts/deploy.sh --unlock で外してください" >&2
    ((rc != 0)) || rc=1
  fi
  rm -rf "$tmp"
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT TERM
# 端末を閉じたとき（SIGHUP）もロックを外すため
# 閉じた端末への書き込みで解放の gcloud が失敗しないよう、標準入出力を外してから終わる
trap 'exec </dev/null >/dev/null 2>&1; exit 129' HUP

# ロックを取る前に確かめるのは、ビルドの後に push で止まらないため
[[ $mode != full ]] || "$root/scripts/push-image.sh" --check

# ロックを取る前に作るのは、ビルドや 60 分の待ちの後に設定の誤りで止まらないため。check ではなく build にするのは、
# check が通す対応表の欠けやサイトが 0 件の状態も、build なら弾くため
pnpm vg config build --out "$tmp/sites.json"

# --- 2. デプロイのロックと、実行中の run・組にできる「前」の確認 ---
token=$(uuidgen | tr '[:upper:]' '[:lower:]')
set +e
fs acquire "$token" "$holder"
rc=$?
set -e
case $rc in
  0) ;;
  2) die "別のデプロイがロックを持っています。自分のデプロイが外し損ねたロックなら scripts/deploy.sh --unlock で外してください" ;;
  *) die "ロックを取れませんでした" ;;
esac

# 途中で --unlock されて別の人が取り直していれば、相手の apply や切り替えを上書きしないよう止める
still_mine() {
  local shown rc=0
  shown=$(fs show) || rc=$?
  case $rc in
    0) grep -qF "token: $token" <<<"$shown" || die "デプロイのロックが外され、別の人が取り直しています。止めました" ;;
    3) die "デプロイのロックが外されています（--unlock）。止めました" ;;
    *) die "デプロイのロックを確かめられませんでした。止めました" ;;
  esac
}

if [[ $mode == infra-only ]]; then
  set +e
  fs wait-idle
  rc=$?
  set -e
  case $rc in
    0) ;;
    5) die "60 分待っても実行中の run が終わらないので止めました" ;;
    *) die "実行中の run を確かめられませんでした" ;;
  esac
else
  set +e
  fs check
  rc=$?
  set -e
  case $rc in
    0) ;;
    4)
      ((force)) || die "止めました。撮った人に確かめてから、続けるなら --force を付けて実行してください"
      echo "--force なので続けます。" >&2
      ;;
    *) die "実行中の run と「前」を確かめられませんでした（--force でも続けません）" ;;
  esac
fi

# 今の世代の名前を active_name に、generation を active_generation に読む。$1 があれば、その世代の sites.json を書く（無ければ空）
read_active() {
  local err=$tmp/active.err
  if ! active_generation=$(gcloud storage objects describe "$config_bucket/sites/active" --format='value(generation)' 2>"$err"); then
    grep -qiE 'not ?found|404|matched no objects' "$err" || {
      cat "$err" >&2
      die "sites/active を読めません"
    }
    active_generation=0
    active_name=
    [[ -z ${1:-} ]] || : >"$1"
    return
  fi
  [[ $active_generation =~ ^[0-9]+$ ]] || die "sites/active の generation を読めません: $active_generation"
  active_name=$(gcloud storage cat "$config_bucket/sites/active")
  [[ -z ${1:-} ]] || gcloud storage cat "$config_bucket/sites/$active_name.json" >"$1"
}

json_or_empty() { if [[ -s $1 ]]; then jq -S . "$1"; else echo '{}'; fi; }

# --- 3. イメージ ---
if [[ $mode == full ]]; then
  docker_logged_in=1
  gcloud auth print-access-token | docker login -u oauth2accesstoken --password-stdin "https://$registry_host"
  digest_of() { gcloud artifacts docker images describe "$1" --format='value(image_summary.digest)'; }
  # TLS を中継する CA のある端末では、イメージの中の pnpm が registry に出られない。build-arg や COPY で渡さないのは、CA がイメージに残るため
  ca_secret=()
  [[ -z ${NODE_EXTRA_CA_CERTS:-} ]] || ca_secret=(--secret "id=ca,src=$NODE_EXTRA_CA_CERTS")
  docker build --platform linux/amd64 -f packages/capture/Dockerfile --build-arg "BASE_REPO=$registry" ${ca_secret[@]+"${ca_secret[@]}"} -t "$registry/vg-capture:$token" .
  "$root/scripts/push-image.sh" "$registry/vg-capture:$token"
  docker build --platform linux/amd64 -f packages/web/Dockerfile ${ca_secret[@]+"${ca_secret[@]}"} -t "$registry/vg-web:$token" .
  "$root/scripts/push-image.sh" "$registry/vg-web:$token"
  capture_digest=$(digest_of "$registry/vg-capture:$token")
  web_digest=$(digest_of "$registry/vg-web:$token")
fi

# --- 4. 設定の新しい世代（まだ使わない） ---
if [[ $mode != infra-only ]]; then
  read_active "$tmp/current.json"
  diff -u --label "今の設定（sites/active）" --label "手元の設定" <(json_or_empty "$tmp/current.json") <(jq -S . "$tmp/sites.json") || true
  confirm "上の差で設定を置きます。知らない削除や変更があれば止めてください。" || die "設定を置かずに止めました"
  gcloud storage cp --if-generation-match=0 "$tmp/sites.json" "$config_bucket/sites/$token.json"
fi

# --- 5. terraform apply ---
if [[ $mode != config-only ]]; then
  if [[ $mode == infra-only ]]; then
    # sites/active と比べないのは、サイトの追加の途中（撮影ジョブを作った後、設定を切り替える前）に、知らない撮影ジョブの削除を見落とすため
    gcloud run jobs list --region "$region" --format='value(metadata.name)' >"$tmp/jobs"
    diff -u --label "今ある撮影ジョブのサイト" --label "手元の config/sites" \
      <(sed -n 's/^vg-cap-//p' "$tmp/jobs" | sort) <(jq -r '.sites[].id' "$tmp/sites.json" | sort) || true
    image_of() { jq -r '[.. | .image? // empty | strings] | first // empty'; }
    capture_digest=$(gcloud run jobs describe vg-ops --region "$region" --format=json | image_of)
    web_digest=$(gcloud run services describe vg-web --region "$region" --format=json | image_of)
    capture_digest=${capture_digest##*@}
    web_digest=${web_digest##*@}
  fi
  [[ $capture_digest =~ ^sha256:[0-9a-f]{64}$ && $web_digest =~ ^sha256:[0-9a-f]{64}$ ]] || die "イメージのダイジェストを読めません（capture: $capture_digest、web: $web_digest）"
  tf init -input=false -backend-config="bucket=$project-tfstate"
  tf plan -input=false -var "capture_digest=$capture_digest" -var "web_digest=$web_digest" -out="$tmp/tfplan"
  confirm "上の plan を apply します。" || die "apply せずに止めました"
  still_mine
  tf apply -input=false "$tmp/tfplan"
fi

[[ $mode != infra-only ]] || exit 0

# --- 6. 疎通確認と、設定の世代の切り替え ---
if [[ $mode == full ]]; then
  gcloud run services describe vg-web --region "$region" --format=json | jq -e '
    (.status.conditions[] | select(.type == "Ready") | .status == "True")
    and .status.latestReadyRevisionName == .status.latestCreatedRevisionName
    and ([.status.traffic[] | select(.latestRevision == true) | .percent] | add) == 100' >/dev/null ||
    die "vg-web の最新のリビジョンが Ready でないか、トラフィックの 100% を受けていません。sites/active は前の世代のままです"
fi
# 待ちを Job の task timeout（3 時間）に任せないのは、そのあいだロックを持ち続けるため
if [[ $mode == full ]]; then
  self_check_failed="vg-ops の --self-check が失敗しました。apply は済んでいて、Job と service は新しいイメージです（sites/active は前の世代のまま）。docs/runbook.md の「止まったとき」"
else
  self_check_failed="今のイメージの vg-ops が --self-check に失敗しました（--config-only はイメージを変えていません）。sites/active は前の世代のままです"
fi
gcloud run jobs execute vg-ops --region "$region" --args=--self-check --task-timeout=600s --wait || die "$self_check_failed"

still_mine
read_active
previous=$active_name
printf '%s' "$token" >"$tmp/active"
gcloud storage cp --if-generation-match="$active_generation" "$tmp/active" "$config_bucket/sites/active"
echo "sites/active を $token に切り替えました（直前の世代: ${previous:-無し}）。" >&2

# --- 7. 古い世代の削除（新しい世代と直前の世代を残す） ---
# ここから先は失敗しても 0 で終える。切り替えは済んでいて、やり直すと新しい世代をもう 1 つ作るだけになるため。残った世代は次のデプロイが消す
# --unlock の後に別の人が取り直していれば、その人がいま置いた世代を消さないよう、削除だけを飛ばす
if ! shown=$(fs show) || ! grep -qF "token: $token" <<<"$shown"; then
  echo "deploy.sh: 切り替えは済んでいます。ロックが自分のものと確かめられないので、古い世代の削除だけを飛ばしました" >&2
elif ! gcloud storage ls "$config_bucket/sites/*.json" | (
  failed=0
  while read -r object; do
    name=${object##*/}
    name=${name%.json}
    [[ $name == "$token" || $name == "$previous" ]] || gcloud storage rm "$object" || failed=1
  done
  exit "$failed"
); then
  echo "deploy.sh: 古い設定の世代を消せませんでした。デプロイは終わっています" >&2
fi
