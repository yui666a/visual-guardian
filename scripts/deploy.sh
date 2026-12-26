#!/usr/bin/env bash
# 本システムのデプロイ（docs/implementation-plan.md 10.2、docs/runbook.md）。デプロイ担当が手元で実行する。
#   scripts/deploy.sh                 イメージのビルド、設定の作り直し、terraform apply、設定の切り替え
#   scripts/deploy.sh --config-only   設定の作り直しと切り替えだけ（config/mattermost-users.yaml の反映）
#   scripts/deploy.sh --config-only --migrate
#                                     config/sites の YAML から最初の世代を作って切り替える（枠への移行と、新しい環境で 1 回だけ）
#   scripts/deploy.sh --config-only --restore <世代の名前>
#                                     サイトの設定を前の世代に戻す（見守りの状態と、外したサイトの記録は今のまま）
#   scripts/deploy.sh --infra-only    今のイメージのまま terraform apply だけ（実行中の run が終わるまで最大 60 分待つ）
#   scripts/deploy.sh --infra-only --login-only
#                                     画面のログインの差だけを、実行中の run を待たずに apply する（ログインに関わるリソースのほかに差があれば止まる）
#   scripts/deploy.sh --unlock        外れ損ねたデプロイのロックを、持ち主と取得時刻を確かめてから外す
#   --force                           実行中の run や組にできる「前」があっても、一覧を出して続ける（通常と --config-only だけ）
set -euo pipefail

die() {
  echo "deploy.sh: $*" >&2
  exit 1
}
usage() {
  echo "使い方: scripts/deploy.sh [--config-only [--migrate | --restore <世代の名前>] | --infra-only [--login-only] | --unlock] [--force]" >&2
  exit 64
}

mode=full
force=0
migrate=0
login_only=0
restore=
while (($#)); do
  arg=$1
  shift
  case $arg in
    --config-only | --infra-only | --unlock)
      [[ $mode == full ]] || usage
      mode=${arg#--}
      ;;
    --force) force=1 ;;
    --migrate) migrate=1 ;;
    --login-only) login_only=1 ;;
    --restore)
      # 名前を絞るのは、この値でバケットのパスを組み立てるため
      [[ ${1:-} =~ ^[A-Za-z0-9_][A-Za-z0-9_-]*$ ]] || usage
      restore=$1
      shift
      ;;
    *) usage ;;
  esac
done
if ((force)) && [[ $mode == infra-only || $mode == unlock ]]; then usage; fi
if ((migrate)) && [[ $mode != config-only ]]; then usage; fi
if ((login_only)) && [[ $mode != infra-only ]]; then usage; fi
if [[ -n $restore ]] && { ((migrate)) || [[ $mode != config-only ]]; }; then usage; fi

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

# infra/main.tf の local.region と同じ値
region=asia-northeast1
registry_host=$region-docker.pkg.dev

# --login-only で許す差。画面のログインの方法・鍵・チームを替えたときに変わるものと、Google に戻すときに直ることのある IAP の付与だけ。
# vg-web を許すのは、実行中の撮影ジョブと Workflow が使わないため
login_addresses='["google_cloud_run_v2_service.web","google_secret_manager_secret_iam_member.web_login[\"mattermost-login-client-secret\"]","google_secret_manager_secret_iam_member.web_login[\"web-session-key\"]","google_monitoring_alert_policy.log_match[\"web_login_failed\"]","google_logging_project_sink.audit","google_logging_project_exclusion.login_callback[0]","google_cloud_run_v2_service_iam_member.web_invoker_iap","google_iap_web_cloud_run_service_iam_policy.web"]'

[[ -f infra/terraform.tfvars ]] || die "infra/terraform.tfvars がありません（docs/runbook.md の 1 章）"
project=$(sed -nE 's/^[[:space:]]*project_id[[:space:]]*=[[:space:]]*"([a-z][a-z0-9-]{4,28}[a-z0-9])"[[:space:]]*$/\1/p' infra/terraform.tfvars | head -1)
[[ -n $project ]] || die "infra/terraform.tfvars の project_id を読めません"
config_bucket=gs://$project-config
registry=$registry_host/$project/vg

# 借りる前に読むのは、ロックの持ち主を vg-tf-admin ではなく本人にするため
holder=$(gcloud config get account 2>/dev/null)
[[ -n $holder ]] || die "gcloud auth login を済ませてください"
# gcloud が account と別の主体の token を返す設定があると、Terraform が借りる元（下の tf）とロックの持ち主が食い違うので止める。
# 設定のプロパティは env -u で外れないので、環境変数とは別に読む。--unlock で止めないのは、Terraform を呼ばず、ロックが残ったときの復旧の手段のため
if [[ $mode != unlock ]]; then
  for name in CLOUDSDK_AUTH_ACCESS_TOKEN_FILE CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE; do
    [[ -z ${!name:-} ]] || die "環境変数 $name があります。gcloud が gcloud auth login のアカウントと別の token を使うので、unset してから実行してください"
  done
  for property in auth/impersonate_service_account auth/access_token_file auth/credential_file_override; do
    value=$(env -u CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT gcloud config get "$property" 2>/dev/null) ||
      die "gcloud の設定 $property を読めません"
    [[ -z $value ]] || die "gcloud の設定に $property があります。gcloud が gcloud auth login のアカウントと別の token を使うので、gcloud config unset $property してから実行してください"
  done
fi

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
# 複製でない clone からの実行を、ビルドや apply の前に止めるため。設定を作り直さないモードでも見る
[[ -f config/mattermost-users.yaml ]] || die "config/mattermost-users.yaml がありません。運用する組織の複製の clone から実行してください（docs/runbook.md の「運用する組織の複製」）。空でよければ users: {} のファイルを追跡します"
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

# --- 2. デプロイのロック、設定の作り直し、実行中の run・組にできる「前」の確認 ---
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

# gcloud storage のエラーの文が、対象が無いことを表しているか
not_found() { grep -qiE 'not ?found|404|matched no objects' "$1"; }

# config バケットから読んだ世代の名前は、形を確かめてから使う
valid_name() {
  local LC_ALL=C
  [[ $1 =~ ^[A-Za-z0-9_-]+$ ]]
}

# 今の世代の名前を active_name に、generation を active_generation に読み、その世代を $1 に書く（無ければ空）
read_active() {
  local err=$tmp/active.err
  if ! active_generation=$(gcloud storage objects describe "$config_bucket/sites/active" --format='value(generation)' 2>"$err"); then
    not_found "$err" || {
      cat "$err" >&2
      die "sites/active を読めません"
    }
    active_generation=0
    active_name=
    : >"$1"
    return
  fi
  [[ $active_generation =~ ^[0-9]+$ ]] || die "sites/active の generation を読めません: $active_generation"
  active_name=$(gcloud storage cat "$config_bucket/sites/active") || die "sites/active を読めません"
  valid_name "$active_name" || die "sites/active の中身が、世代の名前の形ではありません。docs/runbook.md の「消えた設定を戻す」で戻してください"
  gcloud storage cat "$config_bucket/sites/$active_name.json" >"$1" ||
    die "今の設定の世代 $active_name を読めません。上の gcloud のエラーが、無いことを表していれば docs/runbook.md の「消えた設定を戻す」で戻し、通信や認証の失敗なら流し直してください"
}

# 人が確かめる差では、見えない文字（制御文字と、向きを変えるなどの書式文字）を符号位置で出す
visible() {
  jq -Rr 'def hex: [while(. > 0; . / 16 | floor) % 16] | reverse | map(. as $d | "0123456789ABCDEF"[$d:$d + 1]) | add | "0" * (4 - length) + .;
    gsub("(?<c>[\\p{Cc}\\p{Cf}])"; "<U+\(.c | explode[0] | hex)>")'
}
json_or_empty() { if [[ -s $1 ]]; then jq -S . "$1"; else echo '{}'; fi; }

# ロックを取ってから読むのは、その間は画面が設定の変更を断り、作り直しの元が変わらないため。
# 切り替えもこの generation を条件にする。直前に読み直すと、ここから切り替えまでに入った変更を黙って消す
read_active "$tmp/current.json"
if [[ $active_generation == 0 ]]; then
  config_state=none
else
  config_state=$(jq -r 'if has("sources") then "ready" else "before-slots" end' "$tmp/current.json") || die "今の設定の世代 $active_name を読めません"
fi
if ((migrate)); then
  # 移行の後に YAML から作り直すと、画面からの変更が消える
  [[ $config_state != ready ]] || die "枠への移行は済んでいます。サイトの設定は YAML から作り直せません"
elif [[ $config_state == before-slots && $mode == infra-only ]]; then
  # 今のイメージは枠を run に書かないので、枠の Terraform だけが当たると、全ての撮影が失敗する
  die "枠への移行の前なので、--infra-only は使えません。docs/runbook.md の「枠に移す」の順に、通常のデプロイから行ってください"
elif [[ $config_state != ready && $mode == config-only ]]; then
  [[ $config_state == before-slots ]] ||
    die "まだ枠の世代がありません（sites/active がありません）。移行を終えた環境なら、docs/runbook.md の「消えた設定を戻す」で戻してください。初めてなら docs/runbook.md の「枠に移す」の順に行い、--config-only --migrate を付けて実行してください"
  die "今の設定は、枠への移行の前の世代です。移行の途中なら、docs/runbook.md の「枠に移す」の順に、--config-only --migrate を付けて実行してください。版は戻さず、設定だけを移行の前の世代に戻したのなら、sources のある世代に切り替え直してください（docs/runbook.md の「消えた設定を戻す」）"
fi

# ビルドや 60 分の待ちの前に作るのは、設定の誤りで止まるのを後にしないため
built=0
if [[ $mode != infra-only ]] && { ((migrate)) || [[ $config_state == ready ]]; }; then
  gcloud run jobs list --region "$region" --format='value(metadata.name)' >"$tmp/jobs"
  slots=$(sed -nE 's/^vg-cap-(s[0-9]{2})$/\1/p' "$tmp/jobs" | sort | paste -sd, -)
  if ((migrate)); then
    # 古いイメージは枠のある世代を読めない
    [[ -n $slots ]] || die "枠の撮影ジョブがまだありません。先に通常のデプロイ（scripts/deploy.sh）を最後まで終えてください"
    # 枠の撮影ジョブだけを見ないのは、apply が途中で止まると、撮影ジョブだけができて vg-ops が古いイメージのまま残りうるため
    gcloud run jobs describe vg-ops --region "$region" --format=json >"$tmp/ops.json" || die "vg-ops を読めません。通常のデプロイ（scripts/deploy.sh）が途中で止まっていれば、最後まで終えてから流し直してください"
    jq -e '[.. | .name? // empty] | index("VG_CAPTURE_SLOTS") != null' "$tmp/ops.json" >/dev/null ||
      die "vg-ops がまだ枠の版ではありません。先に通常のデプロイ（scripts/deploy.sh）を最後まで終えてください"
    pnpm vg config migrate --slots "$slots" --out "$tmp/sites.json"
  else
    [[ -n $slots ]] || die "枠の撮影ジョブが 1 つもありません。scripts/deploy.sh --infra-only で作ってから流し直してください"
    restore_args=()
    if [[ -n $restore ]]; then
      gcloud storage cat "$config_bucket/sites/$restore.json" >"$tmp/restore.json" || die "戻す先の世代 $restore を読めません"
      # jq の誤りの文を出さないのは、世代の中身が混ざりうるため
      jq -e . "$tmp/restore.json" >/dev/null 2>&1 || die "戻す先の世代 $restore が JSON ではありません"
      restore_args=(--sources-from "$tmp/restore.json")
    fi
    # 一覧に失敗したら止めるのは、空とみなすと、シークレットの残る枠を片付け済みにして、次のサイトの撮影ジョブに読ませるため
    gcloud secrets list --format='value(name)' >"$tmp/secrets" || die "シークレットの一覧を読めません。枠を空きに戻してよいかを確かめられないので止めました"
    pnpm vg config rebuild --active "$tmp/current.json" --slots "$slots" ${restore_args[@]+"${restore_args[@]}"} --secrets "$tmp/secrets" --by "$holder" --out "$tmp/sites.json" >"$tmp/rebuild.out" || {
      cat "$tmp/rebuild.out"
      die "設定を作り直せませんでした。上に「枠 … はありません」と出ていれば、scripts/deploy.sh --infra-only で枠の撮影ジョブを作ってから流し直してください"
    }
    cat "$tmp/rebuild.out"
  fi
  built=1
fi

if ((login_only)); then
  # 待たないのは、誰も入れないときの戻しと、全員のセッションを切るのを急ぐため。実行中の run に触る差は、plan の後で止める
  echo "実行中の run を待たずに続けます（--login-only）。" >&2
elif [[ $mode == infra-only ]]; then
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
publish=0
if ((built)); then
  if [[ $(json_or_empty "$tmp/current.json") == "$(json_or_empty "$tmp/sites.json")" ]]; then
    # 同じ中身の世代を増やさないのは、残す 20 個を使い切り、間違えた変更を戻す元が消えるため
    echo "設定は今の世代と同じなので、切り替えません。" >&2
  else
    diff -u --label "今の設定（sites/active）" --label "新しい設定" <(json_or_empty "$tmp/current.json") <(json_or_empty "$tmp/sites.json") | visible || true
    # 止めないのは、最初の移行が世代を置いた後に失敗した環境でも、流し直せるようにするため
    left=
    if [[ $config_state == none ]] && ! left=$(gcloud storage ls "$config_bucket/sites/*.json" 2>"$tmp/left.err"); then
      not_found "$tmp/left.err" || {
        cat "$tmp/left.err" >&2
        die "設定の世代が残っているかを確かめられません"
      }
    fi
    if [[ -n $left ]]; then
      echo "注意: sites/active が無いのに、設定の世代が残っています。移行を終えた環境なら yes を入力せずに止め、docs/runbook.md の「消えた設定を戻す」に進んでください（続けると、移行の後の変更が消えます）。" >&2
    fi
    confirm "上の差で設定を置きます。知らない削除や変更があれば止めてください。" || die "設定を置かずに止めました"
    gcloud storage cp --if-generation-match=0 "$tmp/sites.json" "$config_bucket/sites/$token.json"
    publish=1
  fi
fi

# --- 5. terraform apply ---
if [[ $mode != config-only ]]; then
  if [[ $mode == infra-only ]]; then
    image_of() { jq -r '[.. | .image? // empty | strings] | first // empty'; }
    capture_digest=$(gcloud run jobs describe vg-ops --region "$region" --format=json | image_of)
    web_digest=$(gcloud run services describe vg-web --region "$region" --format=json | image_of)
    capture_digest=${capture_digest##*@}
    web_digest=${web_digest##*@}
  fi
  [[ $capture_digest =~ ^sha256:[0-9a-f]{64}$ && $web_digest =~ ^sha256:[0-9a-f]{64}$ ]] || die "イメージのダイジェストを読めません（capture: ${capture_digest}、web: ${web_digest}）"
  tf init -input=false -backend-config="bucket=$project-tfstate"
  tf plan -input=false -var "capture_digest=$capture_digest" -var "web_digest=$web_digest" -out="$tmp/tfplan"
  tf show -json "$tmp/tfplan" | jq -r '.planned_values.root_module.resources[] | select(.type == "google_cloud_run_v2_job") | .values.name' | sed -n 's/^vg-cap-//p' | sort >"$tmp/planned"
  # 撮影ジョブが先に消えると、その run の後始末が、消えたジョブの参照に失敗して止まり、ロックが残る。--force でも続けないのは、待てば済むため
  fs active-slots >"$tmp/running" || die "動いている run の枠を確かめられませんでした"
  missing=$(sort "$tmp/running" | comm -23 - "$tmp/planned" | paste -sd' ' -)
  [[ -z $missing ]] || die "動いている run が使う枠が、この plan の後に無くなります: ${missing}。run が終わるのを待って流し直してください"
  # 移行の前の世代では、サイトの数だけ s01 から要る（移行のコマンドと同じ割り当て）
  if [[ $config_state != none ]]; then
    jq -r 'if has("sources") then .sites[].slot else range(1; (.sites | length) + 1) | if . < 10 then "s0\(.)" else "s\(.)" end end' "$tmp/current.json" | sort >"$tmp/used"
    ! LC_ALL=C grep -qvE '^s[0-9]{2}$' "$tmp/used" || die "今の設定の世代の slot が、枠の形ではありません。docs/runbook.md の「消えた設定を戻す」で確かめてください"
    missing=$(comm -23 "$tmp/used" "$tmp/planned" | paste -sd' ' -)
    [[ -z $missing ]] || die "サイトが使う枠が、この plan の後に無くなります: ${missing}。infra/terraform.tfvars の capture_slots を増やしてください"
  fi
  if ((login_only)); then
    # resource_changes が無いときも止まるよう、? を付けない
    others=$(tf show -json "$tmp/tfplan" | jq -r --argjson login "$login_addresses" '.resource_changes[] | select(.change.actions != ["no-op"] and .change.actions != ["read"]) | .address | select(IN($login[]) | not)') || die "plan の差を読めませんでした。apply せずに止めました"
    [[ -z $others ]] || die "ログイン以外の差があるので、apply せずに止めました。差を確かめ、--login-only を外して流してください（実行中の run が終わるまで最大 60 分待ちます）:"$'\n'"$others"
  fi
  confirm "上の plan を apply します。" || die "apply せずに止めました"
  # 画面は、ロックを確かめた直後にデプロイが始まると、その後でサイトを足しうる。足したサイトの枠を消さないため
  generation_before=$active_generation
  read_active "$tmp/latest.json"
  if [[ $active_generation != "$generation_before" ]]; then
    # 使わない世代が、残す 20 個に数えられたり、戻す先に選ばれたりしないようにする
    ((!publish)) || gcloud storage rm "$config_bucket/sites/$token.json" || true
    die "plan を確かめている間に設定が変わりました。apply せずに止めました。流し直してください"
  fi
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

if ((!built)); then
  next="docs/runbook.md の「枠に移す」の順に、scripts/deploy.sh --config-only --migrate を実行してください"
  if [[ $config_state == none ]]; then
    echo "設定は切り替えていません（sites/active がありません）。新しい環境なら、続けて${next}。移行を終えた環境なら、--migrate は使わず、docs/runbook.md の「消えた設定を戻す」に進んでください。" >&2
  else
    echo "設定は切り替えていません。続けて${next}。版は戻さず、設定だけを移行の前の世代に戻したのなら、--migrate は使わず、sources のある世代に切り替え直してください（docs/runbook.md の「消えた設定を戻す」）。" >&2
  fi
  exit 0
fi

using=$active_name
if ((publish)); then
  still_mine
  printf '%s' "$token" >"$tmp/active"
  if ! gcloud storage cp --if-generation-match="$active_generation" "$tmp/active" "$config_bucket/sites/active"; then
    # 書けた後の応答だけが失敗していれば、切り替わっている
    now=$(gcloud storage cat "$config_bucket/sites/active" 2>"$tmp/now.err") || not_found "$tmp/now.err" || {
      cat "$tmp/now.err" >&2
      die "sites/active が切り替わったかを確かめられません。中身が $token なら切り替わっています"
    }
    [[ $now == "$token" ]] || die "sites/active を切り替えられませんでした。デプロイの途中で設定が変わっていれば、流し直すと新しい設定から作り直します"
  fi
  using=$token
  echo "sites/active を $token に切り替えました（直前の世代: ${active_name:-無し}）。" >&2
fi

# --- 7. 古い世代の削除（使っている世代を含めて、新しい順に 20 個を残す） ---
# ここから先は失敗しても 0 で終える。切り替えは済んでいて、やり直すと新しい世代をもう 1 つ作るだけになるため。残った世代は次のデプロイが消す
# --unlock の後に別の人が取り直していれば、その人がいま置いた世代を消さないよう、削除だけを飛ばす
if ! shown=$(fs show) || ! grep -qF "token: $token" <<<"$shown"; then
  echo "deploy.sh: 切り替えは済んでいます。ロックが自分のものと確かめられないので、古い世代の削除だけを飛ばしました" >&2
elif ! gcloud storage ls -l "$config_bucket/sites/*.json" | LC_ALL=C awk 'NF == 3 && $3 ~ /\/sites\/[A-Za-z0-9_-]+\.json$/ {print $2, $3}' | sort -r |
  awk -v using="$config_bucket/sites/$using.json" '$2 != using && ++n > 19 {print $2}' | (
  failed=0
  while read -r object; do
    gcloud storage rm "$object" || failed=1
  done
  exit "$failed"
); then
  echo "deploy.sh: 古い設定の世代を消せませんでした。デプロイは終わっています" >&2
fi
# 作り直したときにも出しているが、ビルドと plan の出力に流れて気づけないため、終わりにもう一度出す
[[ ! -s $tmp/rebuild.out ]] || sed -n '/^注意: /,$p' "$tmp/rebuild.out" >&2
