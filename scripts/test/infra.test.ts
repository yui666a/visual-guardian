import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const infraDir = join(import.meta.dirname, "../../infra");
const tf = (name: string) => readFileSync(join(infraDir, name), "utf8");
const allTf = () =>
  readdirSync(infraDir)
    .filter((f) => f.endsWith(".tf"))
    .map(tf)
    .join("\n");
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const block = (src: string, header: string) => {
  const start = src.indexOf(header);
  assert.ok(start >= 0, `${header} が無い`);
  return src.slice(start, src.indexOf("\n}", start) + 2);
};

test("監査ログの sink は、vg-web と vg-ops の承認・デプロイ記録の行と、SA の借用とシークレットの値の読み取り、config バケットへの書き込みの Data Access 監査ログを、それぞれ括弧でくくって OR でつなぐ", () => {
  const audit = tf("audit.tf");
  assert.match(audit, /^\s*filter\s*=\s*"\(\$\{local\.audit_app\}\) OR \(\$\{local\.audit_data_access\}\) OR \(\$\{local\.audit_config_write\}\)"$/m);
  const app =
    '(jsonPayload.event=\\"approval\\" OR jsonPayload.event=\\"deployment\\" OR jsonPayload.event=\\"site_config_changed\\"${local.audit_login}) AND ' +
    '((resource.type=\\"cloud_run_revision\\" AND resource.labels.service_name=\\"${local.web_name}\\") OR ' +
    '(resource.type=\\"cloud_run_job\\" AND resource.labels.job_name=\\"vg-ops\\"))';
  assert.match(audit, new RegExp(`^\\s*audit_app\\s*=\\s*"${escape(app)}"$`, "m"));
  const run = tf("run.tf");
  assert.match(run, /^\s*web_name\s*=\s*"vg-web"$/m);
  assert.match(block(run, 'resource "google_cloud_run_v2_service" "web"'), /^\s*name\s*=\s*local\.web_name$/m);
  assert.match(run, /^\s*"vg-ops" = \{/m);
  assert.match(block(run, 'resource "google_cloud_run_v2_job" "jobs"'), /^\s*name\s*=\s*each\.key$/m);
  const dataAccess =
    'logName=\\"projects/${var.project_id}/logs/cloudaudit.googleapis.com%2Fdata_access\\" AND ' +
    '(protoPayload.serviceName=\\"iamcredentials.googleapis.com\\" OR protoPayload.serviceName=\\"secretmanager.googleapis.com\\")';
  assert.match(audit, new RegExp(`^\\s*audit_data_access\\s*=\\s*"${escape(dataAccess)}"$`, "m"));
  const configWrite =
    'logName=\\"projects/${var.project_id}/logs/cloudaudit.googleapis.com%2Fdata_access\\" AND protoPayload.serviceName=\\"storage.googleapis.com\\" AND ' +
    'resource.type=\\"gcs_bucket\\" AND resource.labels.bucket_name=\\"${google_storage_bucket.config.name}\\"';
  assert.match(audit, new RegExp(`^\\s*audit_config_write\\s*=\\s*"${escape(configWrite)}"$`, "m"));
});

test("Data Access 監査ログは IAM API と Secret Manager の DATA_READ と、Cloud Storage の DATA_WRITE だけを、除外なしで有効にする", () => {
  for (const [name, service, type] of [
    ["iam", "iam.googleapis.com", "DATA_READ"],
    ["secretmanager", "secretmanager.googleapis.com", "DATA_READ"],
    ["storage", "storage.googleapis.com", "DATA_WRITE"],
  ]) {
    const config = block(tf("audit.tf"), `resource "google_project_iam_audit_config" "${name}"`);
    assert.match(config, new RegExp(`service\\s*=\\s*"${escape(service)}"`));
    assert.match(config, new RegExp(`log_type\\s*=\\s*"${type}"`));
    assert.doesNotMatch(config, /exempted_members/);
    assert.equal([...config.matchAll(/audit_log_config \{/g)].length, 1);
  }
  assert.equal([...allTf().matchAll(/resource "google_project_iam_audit_config"/g)].length, 3);
});

test("運用チームのロールは、シークレットを作って版を足せるが、値の読み取りと、作った後の annotation の変更はできない", () => {
  const role = block(tf("iam.tf"), 'resource "google_project_iam_custom_role" "secret_editor"');
  assert.deepEqual([...role.matchAll(/"(secretmanager\.[^"]+)"/g)].map((m) => m[1]).sort(), [
    "secretmanager.secrets.create", "secretmanager.secrets.get", "secretmanager.secrets.list",
    "secretmanager.versions.add", "secretmanager.versions.get", "secretmanager.versions.list",
  ]);
});

test("撮影ジョブは自分の枠の in/ を読むだけで、out/ には読み取りと作成だけを持つ", () => {
  const iam = tf("iam.tf");
  const roles = (src: string) => [...src.matchAll(/role\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
  const members = (src: string) => [...src.matchAll(/members\s*=\s*\[(.*)\]$/gm)].map((m) => m[1]);
  const cap = "google_service_account.cap[each.key].member";
  const policyIn = block(iam, 'data "google_iam_policy" "cap_in"');
  const policyOut = block(iam, 'data "google_iam_policy" "cap_out"');
  assert.deepEqual(roles(policyIn), ["roles/storage.objectViewer"]);
  assert.deepEqual(roles(policyOut), ["roles/storage.objectViewer", "roles/storage.objectCreator"]);
  assert.deepEqual(members(policyIn), [cap]);
  assert.deepEqual(members(policyOut), [cap, cap]);
  for (const name of ["cap_in", "cap_out"]) {
    const folder = block(iam, `resource "google_storage_managed_folder_iam_policy" "${name}"`);
    assert.match(folder, new RegExp(`managed_folder\\s*=\\s*google_storage_managed_folder\\.capture_${name.slice(4)}\\[each\\.key\\]\\.name`));
    assert.match(folder, new RegExp(`policy_data\\s*=\\s*data\\.google_iam_policy\\.${name}\\[each\\.key\\]\\.policy_data`));
    assert.match(folder, /bucket\s*=\s*google_storage_bucket\.capture\.name/);
  }
  assert.doesNotMatch(allTf(), /resource "google_storage_managed_folder_iam_(member|binding)"/);
});

test("vg-web の IAP を通れるのは、利用者のグループと運用チームのグループだけ", () => {
  const iam = tf("iam.tf");
  const policy = block(iam, 'data "google_iam_policy" "web_iap"');
  assert.match(policy, /role\s*=\s*"roles\/iap\.httpsResourceAccessor"\s*members\s*=\s*\[var\.users_group, var\.ops_group\]/);
  assert.equal([...policy.matchAll(/binding \{/g)].length, 1);
  assert.doesNotMatch(policy, /condition/);
  assert.doesNotMatch(allTf(), /google_iap_web_cloud_run_service_iam_(member|binding)/);
  const web = block(iam, 'resource "google_iap_web_cloud_run_service_iam_policy" "web"');
  assert.match(web, /policy_data\s*=\s*data\.google_iam_policy\.web_iap\.policy_data/);
});

test("監査ログのバケットを読めるのは、運用チームのグループだけ", () => {
  const audit = tf("audit.tf");
  const policy = block(audit, 'data "google_iam_policy" "audit_view"');
  assert.match(policy, /role\s*=\s*"roles\/logging\.viewAccessor"\s*members\s*=\s*\[var\.ops_group\]/);
  assert.equal([...policy.matchAll(/binding \{/g)].length, 1);
  const view = block(audit, 'resource "google_logging_log_view_iam_policy" "audit_view"');
  assert.match(view, /policy_data\s*=\s*data\.google_iam_policy\.audit_view\.policy_data/);
  assert.match(view, /name\s*=\s*"_AllLogs"/);
  assert.match(view, /bucket\s*=\s*google_logging_project_bucket_config\.audit\.bucket_id/);
  assert.doesNotMatch(allTf(), /google_logging_log_view_iam_(member|binding)/);
});

test("結果画面の URL は vg-ops の Job にだけ渡し、独自ドメインがあれば https://<web_domain>、無ければ vg-web の uri にする", () => {
  const run = tf("run.tf");
  assert.match(
    run,
    /for_each = each\.key == "vg-ops" \? \[1\] : \[\]\s*content \{\s*name\s*=\s*"VG_WEB_URL"\s*value\s*=\s*var\.web_domain == null \? google_cloud_run_v2_service\.web\.uri : "https:\/\/\$\{var\.web_domain\}"\s*\}/,
  );
  assert.equal([...run.matchAll(/VG_WEB_URL/g)].length, 1);
  // マッピングの作成（import 忘れ）が失敗したら、VG_WEB_URL を切り替えない
  assert.match(block(run, 'resource "google_cloud_run_v2_job" "jobs"'), /^\s*depends_on\s*=\s*\[[^\]]*\bgoogle_cloud_run_domain_mapping\.web\b[^\]]*\]$/m);
});

test("vg-web には撮影ジョブのイメージダイジェストを VG_CAPTURE_IMAGE_DIGEST の名前でだけ渡す（リリース前チェックの組の条件に使う）", () => {
  const web = block(tf("run.tf"), 'resource "google_cloud_run_v2_service" "web"');
  assert.match(web, /env \{\s*name\s*=\s*"VG_CAPTURE_IMAGE_DIGEST"\s*value\s*=\s*var\.capture_digest\s*\}/);
  assert.match(web, /k != "VG_IMAGE_DIGEST"/, "vg-web 自身のイメージと読み違えないよう、VG_IMAGE_DIGEST は渡さない");
});

test("vg-web のインスタンスの上限は、Mattermost のログインのときだけ 3 と書き、IAP のときは scaling のブロックを書かない（最小の 0 も書かない。API が返さず、plan に毎回出るため）", () => {
  const web = block(tf("run.tf"), 'resource "google_cloud_run_v2_service" "web"');
  assert.doesNotMatch(web, /^\s*scaling\s*\{/m);
  assert.match(web, /dynamic "scaling" \{\s*for_each = var\.mattermost_login == null \? \[\] : \[1\]\s*content \{\s*max_instance_count = 3\s*\}\s*\}/);
  assert.doesNotMatch(web, /min_instance_count/);
});

// ---- Mattermost のログイン ----

test("ログインの方法は mattermost_login だけで決まり、IAP・invoker・アプリに渡す設定を同じ変数から導く", () => {
  assert.doesNotMatch(allTf(), /var\.iap_enabled|variable "iap_enabled"/, "IAP だけを外せる変数を作らない");
  const web = block(tf("run.tf"), 'resource "google_cloud_run_v2_service" "web"');
  assert.match(web, /^\s*iap_enabled\s*=\s*var\.mattermost_login == null$/m);
  assert.match(web, /^\s*invoker_iam_disabled\s*=\s*var\.mattermost_login != null$/m);
  assert.match(web, /dynamic "env" \{\s*for_each = var\.mattermost_login == null \? \[1\] : \[\]\s*content \{\s*name\s*=\s*"VG_IAP_AUDIENCE"/);
  assert.match(web, /dynamic "env" \{\s*for_each = local\.login_env\s*content \{\s*name\s*=\s*env\.key\s*value\s*=\s*env\.value/);
  assert.match(web, /dynamic "env" \{\s*for_each = local\.login_secrets\s*content \{\s*name\s*=\s*env\.key\s*value_source \{\s*secret_key_ref \{\s*secret\s*=\s*env\.value\.secret\s*version\s*=\s*env\.value\.version/);
  const run = tf("run.tf");
  for (const name of ["login_env", "login_secrets"]) assert.match(run, new RegExp(`^\\s*${name} = var\\.mattermost_login == null \\? \\{\\} : \\{$`, "m"));
  // アプリの起動の検査と同じ 6 つを渡す（1 つでも欠けると起動しない）
  const names = [...run.matchAll(/^\s*(VG_LOGIN_[A-Z_]+)\s*=/gm)].map((m) => m[1]).sort();
  const app = readFileSync(join(import.meta.dirname, "../../packages/web/src/login-env.ts"), "utf8");
  assert.deepEqual(names, [...new Set([...app.matchAll(/^ {2}(VG_LOGIN_[A-Z_]+): /gm)].map((m) => m[1]))].sort());
  // ID どうしと版の番号どうしは同じ形で、取り違えても plan と起動では止まらない
  const values = Object.fromEntries([...run.matchAll(/^\s*(VG_LOGIN_[A-Z_]+)\s*=\s*(.+)$/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(values, {
    VG_LOGIN_MATTERMOST_URL: "var.mattermost_url",
    VG_LOGIN_CLIENT_ID: "var.mattermost_login.client_id",
    VG_LOGIN_TEAM_ID: "var.mattermost_login.team_id",
    VG_LOGIN_ORIGIN: "local.web_origin",
    VG_LOGIN_CLIENT_SECRET: '{ secret = "mattermost-login-client-secret", version = var.mattermost_login.client_secret_version }',
    VG_LOGIN_SESSION_KEY: '{ secret = "web-session-key", version = var.mattermost_login.session_key_version }',
  });
  assert.match(run, /^\s*web_origin = var\.web_domain == null \? "https:\/\/\$\{local\.web_name\}-\$\{local\.project_number\}\.\$\{local\.region\}\.run\.app" : "https:\/\/\$\{var\.web_domain\}"$/m);
});

test("mattermost_login は省け、ID と版の番号の形、ログインに使えない mattermost_url を plan で止める", () => {
  const variable = block(tf("variables.tf"), 'variable "mattermost_login"');
  assert.match(variable, /^\s*default\s*=\s*null$/m);
  assert.doesNotMatch(variable, /optional\(/, "欄の書き忘れを通さない");
  const patterns = [...variable.matchAll(/regex\("(.*?)", (?:v|var\.mattermost_url)\)/g)].map((m) => new RegExp(m[1]!));
  const [id, version, shape, forbidden] = patterns;
  assert.equal(patterns.length, 4);
  // 括弧がずれると、正しい URL まで拒む（can の中に && が入る）ので、式の全体を見る
  assert.ok(variable.includes(`condition     = var.mattermost_login == null || (can(regex("${shape!.source.replaceAll("\\/", "/")}", var.mattermost_url)) && !can(regex("[?#]", var.mattermost_url)))`));
  const url = { test: (v: string) => shape!.test(v) && !forbidden!.test(v) };
  assert.ok(id!.test("a1".repeat(13)));
  for (const bad of ["", "a".repeat(25), "a".repeat(27), "A".repeat(26), `${"a".repeat(26)} `]) assert.ok(!id!.test(bad), bad);
  assert.ok(version!.test("12"));
  for (const bad of ["latest", "", "0", "1 "]) assert.ok(!version!.test(bad), bad);
  for (const ok of ["https://mattermost.example.com", "https://example.com/chat/", "https://mattermost.example.com:8443", "https://mattermost.example.com:18065"]) assert.ok(url.test(ok), ok);
  for (const bad of ["http://mattermost.example.com", "https://mattermost.example.com?", "https://mattermost.example.com/#", "https://u:p@mattermost.example.com", "https://mattermost.example.com ", "https://mattermost.example.com\u3000", "https://mattermost.example.com:99999"]) assert.ok(!url.test(bad), bad);
});

test("ログインのシークレットの付与と callback のログの除外は、Mattermost のときだけ、vg-web より先に作って後に消す。IAP の付与は消さない", () => {
  const grant = block(tf("iam.tf"), 'resource "google_secret_manager_secret_iam_member" "web_login"');
  assert.match(grant, /for_each\s*=\s*toset\(\[for s in local\.login_secrets : s\.secret\]\)/);
  assert.match(grant, /member\s*=\s*google_service_account\.web\.member/);
  assert.match(grant, /role\s*=\s*"roles\/secretmanager\.secretAccessor"/);
  const exclusion = block(tf("audit.tf"), 'resource "google_logging_project_exclusion" "login_callback"');
  assert.match(exclusion, /^\s*count\s*=\s*var\.mattermost_login == null \? 0 : 1$/m);
  const web = block(tf("run.tf"), 'resource "google_cloud_run_v2_service" "web"');
  for (const [body, name] of [[grant, "google_secret_manager_secret_iam_member.web_login"], [exclusion, "google_logging_project_exclusion.login_callback"]] as const) {
    assert.match(body, /lifecycle \{\s*create_before_destroy\s*=\s*true\s*\}/, name);
    assert.match(web, new RegExp(`^ {2}depends_on = \\[.*\\b${escape(name)}\\b.*\\]$`, "m"), name);
  }
  for (const header of ['resource "google_cloud_run_v2_service_iam_member" "web_invoker_iap"', 'resource "google_iap_web_cloud_run_service_iam_policy" "web"']) assert.doesNotMatch(block(tf("iam.tf"), header), /mattermost_login|^\s*(?:count|for_each)\s*=/m, header);
});

test("callback のログの除外は、vg-web の要求のログの、パスの全体が /auth/callback の行だけに当たる", () => {
  const filter = hclString(block(tf("audit.tf"), 'resource "google_logging_project_exclusion" "login_callback"'), "filter");
  const [log, type, service, url, ...rest] = filter.split(" AND ");
  assert.deepEqual([log, type, service, rest], ['logName=\\"projects/${var.project_id}/logs/run.googleapis.com%2Frequests\\"', 'resource.type=\\"cloud_run_revision\\"', 'resource.labels.service_name=\\"${local.web_name}\\"', []]);
  const pattern = new RegExp(/^httpRequest\.requestUrl=~\\"(.*)\\"$/.exec(url!)![1]!);
  for (const hit of ["https://vg.example.com/auth/callback?code=x&state=y", "https://vg.example.com/auth/callback"]) assert.ok(pattern.test(hit), hit);
  for (const miss of ["https://vg.example.com/?x=/auth/callback", "https://vg.example.com/?x=https://a/auth/callback", "https://vg.example.com/auth/callbacks", "https://vg.example.com/x/auth/callback"]) assert.ok(!pattern.test(miss), miss);
});

test("ログインの event を監査ログに送るのは Mattermost のときだけで、名前はコードと一致する", () => {
  const login = hclString(tf("audit.tf").replace(/audit_login = var\.mattermost_login == null \? "" : /, "audit_login = "), "audit_login");
  assert.match(tf("audit.tf"), /audit_login = var\.mattermost_login == null \? "" : "/);
  const events = [...login.matchAll(/ OR jsonPayload\.event=\\"([a-z_]+)\\"/g)].map((m) => m[1]);
  assert.equal(events.map((e) => ` OR jsonPayload.event=\\"${e}\\"`).join(""), login);
  assert.deepEqual(events, ["web_login", "web_login_rejected", "web_logout"]);
  const code = readFileSync(join(import.meta.dirname, "../../packages/web/src/login.ts"), "utf8");
  for (const e of events) assert.match(code, new RegExp(`deps\\.warn\\("${e}"`), e);
});

test("独自ドメインのマッピングは web_domain があるときだけ置き、vg-web を名前で指し、Terraform からは消さず、手で作ったものを import しても置き換えにならない", () => {
  const mapping = block(tf("run.tf"), 'resource "google_cloud_run_domain_mapping" "web"');
  assert.match(mapping, /^\s*count\s*=\s*var\.web_domain == null \? 0 : 1$/m);
  assert.match(mapping, /^\s*name\s*=\s*var\.web_domain$/m);
  assert.match(mapping, /^\s*location\s*=\s*local\.region$/m);
  assert.match(mapping, /^\s*deletion_policy\s*=\s*"PREVENT"$/m);
  assert.match(mapping, /metadata \{\s*namespace\s*=\s*var\.project_id\s*\}/);
  assert.match(mapping, /spec \{\s*route_name\s*=\s*google_cloud_run_v2_service\.web\.name\s*\}/);
  assert.doesNotMatch(mapping, /force_override/);
  assert.match(mapping, /lifecycle \{\s*ignore_changes\s*=\s*\[spec\[0\]\.certificate_mode\]\s*\}/, "手で作ったマッピングを import しても置き換えにならない");
  assert.equal([...allTf().matchAll(/resource "google_cloud_run_domain_mapping"/g)].length, 1);
});

test("web_domain は省略でき、64 文字までのスキームの無い英小文字のホスト名だけを通す", () => {
  const variable = block(tf("variables.tf"), 'variable "web_domain"');
  assert.match(variable, /^\s*default\s*=\s*null$/m);
  const condition = /^\s*condition\s*=\s*var\.web_domain == null \|\| \(length\(var\.web_domain\) <= 64 && can\(regex\("(.*)", var\.web_domain\)\)\)$/m.exec(variable);
  assert.ok(condition);
  const pattern = new RegExp(condition[1].replaceAll("\\\\", "\\"));
  const accepts = (v: string) => v.length <= 64 && pattern.test(v);
  for (const ok of ["vg.example.com", "a.b-c.example.co.jp", "vg.xn--zckzah", `${"a".repeat(56)}.example`]) assert.ok(accepts(ok), ok);
  assert.ok(pattern.test(`${"a".repeat(63)}.com`));
  assert.ok(!pattern.test(`${"a".repeat(64)}.com`));
  for (const bad of ["localhost", "-a.example.com", "a-.example.com", `${"a".repeat(57)}.example`, "VG.example.com", "https://vg.example.com", "vg.example.com.", "vg.example.com/", "vg..example.com", "vg.example.123"]) {
    assert.ok(!accepts(bad), bad);
  }
});

test("Compute Engine の既定の SA に自動で付く editor を、API の有効化の後に外し、ほかに editor を付けない", () => {
  const remove = block(tf("iam.tf"), 'resource "google_project_iam_member_remove" "compute_default_editor"');
  assert.match(remove, /^\s*role\s*=\s*"roles\/editor"$/m);
  assert.match(remove, /^\s*member\s*=\s*"serviceAccount:\$\{local\.project_number\}-compute@developer\.gserviceaccount\.com"$/m);
  assert.match(remove, /^\s*project\s*=\s*var\.project_id$/m);
  assert.match(remove, /^\s*depends_on\s*=\s*\[google_project_service\.apis, /m);
  // ロックを取らずにポリシーを書き換えるので、同じ apply のプロジェクトの IAM の変更の後に回す
  for (const dep of ["google_project_iam_member.project", "google_project_iam_member.cap_secrets", "google_project_iam_audit_config.iam", "google_project_iam_audit_config.secretmanager", "google_project_iam_audit_config.storage", "google_project_iam_member_remove.cloudbuild_legacy"]) {
    assert.match(remove, new RegExp(`depends_on\\s*=\\s*\\[[^\\]]*\\b${dep.replaceAll(".", "\\.")}\\b`), dep);
  }
  assert.equal([...allTf().matchAll(/"roles\/editor"/g)].length, 1);
});

test("監査ログのバケットは 400 日の保持でロックし、sink の宛先にする", () => {
  const audit = tf("audit.tf");
  const bucket = block(audit, 'resource "google_logging_project_bucket_config" "audit"');
  assert.match(bucket, /retention_days\s*=\s*400\b/);
  assert.match(bucket, /locked\s*=\s*true\b/);
  assert.match(bucket, /bucket_id\s*=\s*"vg-audit"/);
  assert.match(bucket, /location\s*=\s*local\.region/);
  const sink = block(audit, 'resource "google_logging_project_sink" "audit"');
  assert.match(sink, /name\s*=\s*"vg-audit"/);
  assert.doesNotMatch(sink, /disabled|exclusions/);
  assert.match(sink, /destination\s*=\s*"logging\.googleapis\.com\/\$\{google_logging_project_bucket_config\.audit\.id\}"/);
});

test("vg-web の IAP のポリシーは、Terraform が作る vg-web のサービスを名前で指す", () => {
  const web = block(tf("iam.tf"), 'resource "google_iap_web_cloud_run_service_iam_policy" "web"');
  assert.match(web, /cloud_run_service_name\s*=\s*google_cloud_run_v2_service\.web\.name/);
  assert.match(web, /location\s*=\s*local\.region/);
});

test("承認・デプロイ記録を出す vg-web と Job は、監査ログの sink ができてから新しい版にする", () => {
  const run = tf("run.tf");
  for (const header of ['resource "google_cloud_run_v2_job" "jobs"', 'resource "google_cloud_run_v2_service" "web"']) {
    assert.match(block(run, header), /^\s*depends_on\s*=\s*\[[^\]]*google_logging_project_sink\.audit[^\]]*\]/m);
  }
});

test("vg-web の IAP の JWT の audience は、プロジェクト番号・リージョン・サービス名で組み立てる", () => {
  assert.match(
    block(tf("run.tf"), 'resource "google_cloud_run_v2_service" "web"'),
    /name\s*=\s*"VG_IAP_AUDIENCE"\s*value\s*=\s*"\/projects\/\$\{local\.project_number\}\/locations\/\$\{local\.region\}\/services\/\$\{local\.web_name\}"/,
  );
});

test("利用者のグループは group:<メール> の形だけを受け付け、既定値を持たない", () => {
  const variable = block(tf("variables.tf"), 'variable "users_group"');
  const condition = /condition\s*=\s*can\(regex\("(.*)", var\.users_group\)\)$/m.exec(variable);
  assert.ok(condition);
  const pattern = new RegExp(condition[1].replaceAll("\\\\", "\\"));
  assert.ok(pattern.test("group:vg-users@example.com"));
  assert.ok(pattern.test("group:o'brien-team@example.com"));
  for (const value of ["group:", "group:vg-users", "group:vg-users@example.com ", "group:vg-users@example.com\u3000", "user:a@example.com", "vg-users@example.com"]) {
    assert.ok(!pattern.test(value), value);
  }
  assert.doesNotMatch(variable, /^\s*default\s*=/m);
});

// event → 送り元（docs/implementation-plan.md 4 章「監視」）。送り元は vg-ops の Job と vg-web だけで、撮影ジョブと vg-ingest は入れない。
// notify_post_failed・dm_unresolved は通知の口を vg-web と共有するので両方
const ALERT_SOURCES: Record<string, "ops" | "web" | "both"> = {
  run_failed: "ops",
  shard_failed: "ops",
  lock_check_failed: "ops",
  daily_overdue: "ops",
  sitemap_failed_repeated: "ops",
  login_failed_repeated: "ops",
  notify_post_failed: "both",
  dm_unresolved: "both",
  baseline_unreadable: "ops",
  run_unreadable: "ops",
  orphan_capture: "ops",
  finished_post_failed: "ops",
  baseline_orphans_exhausted: "web",
  web_error: "web",
  decision_failed: "web",
  iap_keys_fetch_failed: "web",
  iap_rejected: "web",
  site_needs_deployer: "web",
  web_login_failed: "web",
};
/** Mattermost のログインのときだけ作るアラート */
const LOGIN_ALERTS = ["web_login_failed"];
// 名前を変えた event の旧名。イメージが前の版のあいだも届くよう、同じポリシーで受ける
const OLD_NAMES: Readonly<Record<string, string>> = { notify_post_failed: "mattermost_post_failed" };
const WORKFLOW_ALERT = "Workflows の失敗";
const hclString = (src: string, name: string) => {
  const m = new RegExp(`^\\s*${escape(name)}\\s*=\\s*"(.*)"$`, "m").exec(src);
  assert.ok(m, `${name} が無い`);
  return m[1];
};
const alertsIn = (header: string) => {
  const src = tf("monitoring.tf");
  const start = src.indexOf(header);
  assert.ok(start >= 0, `${header} が無い`);
  const lines = src
    .slice(src.indexOf("\n", start) + 1, src.indexOf("\n  }", start))
    .split("\n")
    .filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));
  // 読めない形の行（引用符の無いキー、行末のコメント）を黙って飛ばすと、送り元を絞らないポリシーを足してもテストが通るため
  const entries = lines.map((l) => /^\s*"([^"]+)"\s*=\s*"(.*)"$/.exec(l));
  for (const [i, m] of entries.entries()) assert.ok(m, `log_alerts の行を読めない: ${lines[i]}`);
  return new Map(entries.map((m) => [m![1], m![2]]));
};
const loginAlerts = () => alertsIn("login_alerts = var.mattermost_login == null ? {} : {");
const logAlerts = () => new Map([...alertsIn("log_alerts = {"), ...loginAlerts()]);

test("ログ一致のアラートは、計画 4 章「監視」の 18 件の event と Workflows の失敗、Mattermost のログインのときの 1 件だけで、event ごとに送り元を括弧でくくって絞る", () => {
  const src = tf("monitoring.tf");
  assert.equal(hclString(src, "src_ops"), '(resource.type=\\"cloud_run_job\\" AND resource.labels.job_name=\\"vg-ops\\")');
  assert.equal(hclString(src, "src_web"), '(resource.type=\\"cloud_run_revision\\" AND resource.labels.service_name=\\"${local.web_name}\\")');
  const alerts = logAlerts();
  assert.deepEqual([...alerts.keys()].sort(), [...Object.keys(ALERT_SOURCES), WORKFLOW_ALERT].sort());
  assert.deepEqual([...loginAlerts().keys()], LOGIN_ALERTS);
  const source = { ops: "${local.src_ops}", web: "${local.src_web}", both: "(${local.src_ops} OR ${local.src_web})" };
  for (const [event, from] of Object.entries(ALERT_SOURCES)) {
    const old = OLD_NAMES[event];
    const names = old === undefined ? `jsonPayload.event=\\"${event}\\"` : `(jsonPayload.event=\\"${event}\\" OR jsonPayload.event=\\"${old}\\")`;
    assert.equal(alerts.get(event), `${names} AND ${source[from]}`, event);
  }
  assert.equal(
    alerts.get(WORKFLOW_ALERT),
    'resource.type=\\"workflows.googleapis.com/Workflow\\" AND resource.labels.workflow_id=\\"vg-run\\" AND (severity>=ERROR OR jsonPayload.state=\\"FAILED\\")',
  );
  assert.doesNotMatch(allTf(), /^\s*label_extractors\s*=/m);
});

test("アラートにする event と生存の event は、コードがログを出す呼び出しの名前と一致する", () => {
  const roots = ["capture", "shared", "web"].map((p) => join(import.meta.dirname, "../../packages", p, "src"));
  const code = roots
    .flatMap((root) => readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => readFileSync(join(root, f), "utf8")))
    .join("\n");
  for (const event of [...Object.keys(ALERT_SOURCES), "check_daily_alive"]) {
    // 旧名でもよいのは、コードだけを前の版に戻す PR（docs/runbook.md 4 章）を通すため
    const names = [event, OLD_NAMES[event]].filter((n) => n !== undefined).map(escape).join("|");
    assert.match(code, new RegExp(`\\b(?:log|warn)\\(\\s*"(?:${names})"`), event);
  }
});

test("投稿の失敗のアラートは、作り直さずに名前を移し、新しい event 名を出す Job と service より先に更新する", () => {
  assert.match(tf("monitoring.tf"), /^moved \{\n\s*from = google_monitoring_alert_policy\.log_match\["mattermost_post_failed"\]\n\s*to\s*= google_monitoring_alert_policy\.log_match\["notify_post_failed"\]\n\}$/m);
  for (const header of ['resource "google_cloud_run_v2_job" "jobs"', 'resource "google_cloud_run_v2_service" "web"']) {
    assert.match(block(tf("run.tf"), header), /^ {2}depends_on = \[.*\bgoogle_monitoring_alert_policy\.log_match\b.*\]$/m, header);
  }
});

test("notify_webhook_url_version は省略でき、版の番号だけを通す（latest と空文字は拒む）", () => {
  const variable = block(tf("variables.tf"), 'variable "notify_webhook_url_version"');
  assert.match(variable, /^\s*default\s*=\s*null$/m);
  const condition = /^\s*condition\s*=\s*var\.notify_webhook_url_version == null \|\| can\(regex\("(.*)", var\.notify_webhook_url_version\)\)$/m.exec(variable);
  assert.ok(condition);
  const pattern = new RegExp(condition[1]);
  for (const ok of ["1", "12"]) assert.ok(pattern.test(ok), ok);
  for (const bad of ["latest", "", "0", "1 "]) assert.ok(!pattern.test(bad), bad);
});

test("通知の認証情報は、使う通知先の 1 つだけを vg-ops の Job と vg-web に、シークレットの参照で渡す", () => {
  const run = tf("run.tf");
  assert.match(run, /^\s*VG_NOTIFY_KIND\s*=\s*var\.notify_webhook_url_version == null \? "mattermost" : "webhook"$/m);
  assert.match(
    run,
    /notify_secret = \(\s*var\.notify_webhook_url_version == null\s*\? \{ env = "VG_MATTERMOST_TOKEN", secret = "mattermost-bot-token", version = var\.mattermost_token_version \}\s*: \{ env = "VG_NOTIFY_WEBHOOK_URL", secret = "notify-webhook-url", version = var\.notify_webhook_url_version \}\s*\)/,
  );
  const reference = /name\s*=\s*local\.notify_secret\.env\s*value_source \{\s*secret_key_ref \{\s*secret\s*=\s*local\.notify_secret\.secret\s*version\s*=\s*local\.notify_secret\.version\s*\}/g;
  assert.equal([...run.matchAll(reference)].length, 2);
  // 残りの 1 つは、Mattermost のログインのシークレット
  assert.equal([...run.matchAll(/secret_key_ref \{/g)].length, 3);
  assert.deepEqual([...run.matchAll(/^\s*"?([\w$-]+(?:\{s\})?)"? = \{ sa = .*\btoken = true\b/gm)].map((m) => m[1]), ["vg-ops"]);
});

test("webhook の URL への付与は、送る環境でだけ足し、Job と service より先に作って後に消す", () => {
  for (const [name, account, header] of [
    ["webhook_ops", "ops", 'resource "google_cloud_run_v2_job" "jobs"'],
    ["webhook_web", "web", 'resource "google_cloud_run_v2_service" "web"'],
  ]) {
    const member = block(tf("iam.tf"), `resource "google_secret_manager_secret_iam_member" "${name}"`);
    assert.match(member, /^\s*count\s*=\s*var\.notify_webhook_url_version == null \? 0 : 1$/m);
    assert.match(member, /^\s*secret_id\s*=\s*"notify-webhook-url"$/m);
    assert.match(member, new RegExp(`^\\s*member\\s*=\\s*google_service_account\\.${account}\\.member$`, "m"));
    assert.match(member, /^\s*role\s*=\s*"roles\/secretmanager\.secretAccessor"$/m);
    assert.match(member, /^\s*create_before_destroy\s*=\s*true$/m);
    assert.match(block(tf("run.tf"), header), new RegExp(`^ {2}depends_on = \\[.*\\bgoogle_secret_manager_secret_iam_member\\.${name}\\b.*\\]$`, "m"));
  }
});

test("送り元を vg-ops に限る event は vg-web のコードに無く、vg-web に限る event は撮影と vg-ops のコードに無い", () => {
  const read = (pkg: string) => {
    const root = join(import.meta.dirname, "../../packages", pkg, "src");
    return readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => readFileSync(join(root, f), "utf8")).join("\n");
  };
  // packages/shared から出す event（orphan_capture・baseline_unreadable・run_unreadable・baseline_orphans_exhausted）は、
  // どのプロセスが呼ぶかを import の連鎖まで追わないと決まらないので、ここでは確かめない
  const code = { web: read("web"), capture: read("capture") };
  for (const [event, from] of Object.entries(ALERT_SOURCES)) {
    const re = new RegExp(`\\b(?:log|warn)\\(\\s*"${escape(event)}"`);
    if (from === "ops") assert.doesNotMatch(code.web, re, event);
    if (from === "web") assert.doesNotMatch(code.capture, re, event);
  }
});

test("アラートにする event は、計画 4 章「監視」に全て書かれている", () => {
  const plan = readFileSync(join(import.meta.dirname, "../../docs/implementation-plan.md"), "utf8");
  const row = plan.split("\n").find((l) => l.startsWith("| 監視 |"));
  assert.ok(row, "計画 4 章に「監視」の行が無い");
  for (const event of Object.keys(ALERT_SOURCES)) assert.ok(row.includes(`\`${event}\``), event);
});

test("ログ一致のアラートは、全ての宛先に 5 分おきまで通知し、30 分で閉じ、開いたときだけ通知する。説明に外から来る値を差し込まない", () => {
  const src = tf("monitoring.tf");
  const policy = block(src, 'resource "google_monitoring_alert_policy" "log_match"');
  assert.match(policy, /^\s*for_each\s*=\s*merge\(local\.log_alerts, local\.login_alerts\)$/m);
  assert.match(policy, /filter\s*=\s*each\.value/);
  assert.match(policy, /notification_rate_limit \{\s*period\s*=\s*"300s"\s*\}/);
  assert.match(policy, /auto_close\s*=\s*"1800s"/);
  assert.match(policy, /notification_prompts\s*=\s*\["OPENED"\]/);
  assert.match(policy, /mime_type\s*=\s*"text\/markdown"/);
  // Monitoring の変数（${log.…} など）は Terraform では $${ と書くので、それが無ければ通知に差し込まれる値は無い
  assert.doesNotMatch(src, /\$\$\{/);
});

test("完了確認の生存の指標は vg-ops だけを数え、途絶のポリシーは指標を参照して 13 時間で開き、変数に連動しない", () => {
  const src = tf("monitoring.tf");
  const metric = block(src, 'resource "google_logging_metric" "check_daily_alive"');
  assert.match(metric, /^\s*filter\s*=\s*"jsonPayload\.event=\\"check_daily_alive\\" AND \$\{local\.src_ops\}"$/m);
  assert.match(metric, /metric_kind\s*=\s*"DELTA"/);
  assert.match(metric, /value_type\s*=\s*"INT64"/);
  const policy = block(src, 'resource "google_monitoring_alert_policy" "check_daily_absent"');
  assert.match(policy, /filter\s*=\s*"metric\.type=\\"logging\.googleapis\.com\/user\/\$\{google_logging_metric\.check_daily_alive\.name\}\\" AND resource\.type=\\"cloud_run_job\\""/);
  assert.match(policy, /duration\s*=\s*"46800s"/);
  assert.match(policy, /alignment_period\s*=\s*"600s"/);
  assert.match(policy, /per_series_aligner\s*=\s*"ALIGN_SUM"/);
  assert.match(policy, /notification_prompts\s*=\s*\["OPENED"\]/);
  assert.doesNotMatch(policy, /^\s*auto_close\s*=/m);
  assert.doesNotMatch(policy, /^ {2}(enabled|count|for_each)\s*=/m);
  assert.doesNotMatch(policy, /check_daily_paused/);
});

test("全てのアラートと予算は、alert_emails の全ての宛先に送り、新しいリソースは API の有効化の後に作る", () => {
  const src = tf("monitoring.tf");
  assert.match(src, /^\s*alert_channels\s*=\s*\[for c in google_monitoring_notification_channel\.email : c\.id\]$/m);
  assert.match(block(src, 'resource "google_monitoring_notification_channel" "email"'), /for_each\s*=\s*toset\(var\.alert_emails\)/);
  const policies = [...allTf().matchAll(/resource "google_monitoring_alert_policy" "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(policies, ["log_match", "check_daily_absent"]);
  for (const name of policies) {
    assert.match(block(src, `resource "google_monitoring_alert_policy" "${name}"`), /notification_channels\s*=\s*local\.alert_channels/, name);
  }
  assert.match(block(tf("budget.tf"), 'resource "google_billing_budget" "vg"'), /monitoring_notification_channels\s*=\s*local\.alert_channels/);
  for (const [file, header] of [
    ["monitoring.tf", 'resource "google_monitoring_notification_channel" "email"'],
    ["monitoring.tf", 'resource "google_monitoring_alert_policy" "log_match"'],
    ["monitoring.tf", 'resource "google_logging_metric" "check_daily_alive"'],
    ["monitoring.tf", 'resource "google_monitoring_alert_policy" "check_daily_absent"'],
    ["budget.tf", 'resource "google_billing_budget" "vg"'],
    ["audit.tf", 'resource "google_project_iam_audit_config" "secretmanager"'],
  ]) {
    assert.match(block(tf(file), header), /depends_on\s*=\s*\[google_project_service\.apis\]/, header);
  }
});

test("予算はこのプロジェクトだけに限り、変数 budget の金額で 50%・90%・100% に通知し、請求先アカウントの既定の受け取り手も残す", () => {
  const budget = block(tf("budget.tf"), 'resource "google_billing_budget" "vg"');
  assert.match(budget, /billing_account\s*=\s*var\.billing_account/);
  // 計上の基準（クレジットの扱い、サービスやラベルでの絞り込み）を既定から変えない
  assert.match(budget, /budget_filter \{\n\s*projects\s*=\s*\["projects\/\$\{local\.project_number\}"\]\n\s*\}/);
  assert.match(budget, /currency_code\s*=\s*var\.budget\.currency/);
  assert.match(budget, /units\s*=\s*tostring\(var\.budget\.units\)/);
  assert.deepEqual([...budget.matchAll(/threshold_percent\s*=\s*([0-9.]+)/g)].map((m) => Number(m[1])), [0.5, 0.9, 1]);
  assert.doesNotMatch(budget, /^\s*disable_default_iam_recipients\s*=/m);
  // 月の実際の支出で数える（既定の CURRENT_SPEND と月）ことを変えない
  assert.doesNotMatch(budget, /^\s*(spend_basis|calendar_period)\s*=|custom_period/m);
});

test("alert_emails は既定を持たず null を受け付けず、1〜5 件のメールの形だけを通す。budget は既定が USD 50、billing_account は常に検証する", () => {
  const variables = tf("variables.tf");
  const emails = block(variables, 'variable "alert_emails"');
  assert.doesNotMatch(emails, /^\s*default\s*=/m);
  assert.match(emails, /nullable\s*=\s*false/);
  const condition = /^\s*condition\s*=\s*length\(var\.alert_emails\) >= 1 && length\(var\.alert_emails\) <= 5 && alltrue\(\[for e in var\.alert_emails : can\(regex\("(.*)", e\)\)\]\)$/m.exec(emails);
  assert.ok(condition);
  const source = condition[1].replaceAll("\\\\", "\\");
  assert.doesNotMatch(source, /\\[sSdDwWbB]/, "JavaScript と RE2 で意味が違う文字クラスを使わない");
  const pattern = new RegExp(source);
  for (const ok of ["a@example.com", "ops-alerts+vg@sub.example.com", "o'brien@example.com"]) assert.ok(pattern.test(ok), ok);
  for (const ng of ["", "a@", "@example.com", "a@example", "a b@example.com", "a@example.com ", "a@example.com\u3000", "a@example.com\n"]) {
    assert.ok(!pattern.test(ng), JSON.stringify(ng));
  }
  const budget = block(variables, 'variable "budget"');
  assert.match(budget, /nullable\s*=\s*false/);
  assert.match(budget, /default\s*=\s*\{ currency = "USD", units = 50 \}/);
  assert.match(
    budget,
    /^\s*condition\s*=\s*can\(regex\("\^\[A-Z\]\{3\}\$", var\.budget\.currency\)\) && var\.budget\.units >= 1 && floor\(var\.budget\.units\) == var\.budget\.units$/m,
  );
  assert.match(
    block(variables, 'variable "billing_account"'),
    /^\s*condition\s*=\s*can\(regex\("\^\[0-9A-Z\]\{6\}-\[0-9A-Z\]\{6\}-\[0-9A-Z\]\{6\}\$", var\.billing_account\)\)$/m,
  );
});

test("運用チームは、手元の ADC で vg rediff を動かすときにこのプロジェクトをクォータプロジェクトにするため serviceUsageConsumer を持つ", () => {
  assert.match(tf("iam.tf"), /^\s*"roles\/serviceusage\.serviceUsageConsumer",$/m);
});

test("tfvars の例は check_daily_paused と budget を示し、alert_emails と billing_account は写したままでは使えないようコメントにしておく", () => {
  const example = readFileSync(join(infraDir, "terraform.tfvars.example"), "utf8");
  assert.match(example, /^#\s*check_daily_paused\s*=\s*false$/m);
  assert.match(example, /^#\s*budget\s*=/m);
  assert.match(example, /^#\s*alert_emails\s*=/m);
  assert.doesNotMatch(example, /^\s*alert_emails\s*=/m);
  // 例の請求先は validation を通るので、写したまま誤った請求先で予算を作らないようコメントにしておく
  assert.match(example, /^#\s*billing_account\s*=/m);
  assert.doesNotMatch(example, /^\s*billing_account\s*=/m);
});

test("アラートの説明が指す runbook の「アラートの表」があり、全てのアラートの名前がその表の 1 列目にある", () => {
  const runbook = readFileSync(join(import.meta.dirname, "../../docs/runbook.md"), "utf8");
  const src = tf("monitoring.tf");
  assert.match(src, /「アラートの表」/);
  const start = runbook.indexOf("\n### アラートの表\n");
  assert.ok(start >= 0, "runbook に「アラートの表」の節が無い");
  const section = runbook.slice(start, runbook.indexOf("\n### ", start + 1));
  const names = [...[...logAlerts().keys()].map((k) => `vg: ${k}`), /display_name\s*=\s*"(vg: check_daily_alive の途絶)"/.exec(src)![1]];
  for (const name of names) assert.match(section, new RegExp(`^\\| ${escape(name)} \\|`, "m"), name);
});

test("複製の CI は PR のコードを vg-ci-build で動かし、vg-ci-build はログのバケットにしか書けず、ログを Cloud Logging に書かない", () => {
  const src = tf("ci.tf");
  const trigger = block(src, 'resource "google_cloudbuild_trigger" "ci"');
  assert.match(trigger, /service_account\s*=\s*google_service_account\.ci\[0\]\.id/);
  assert.match(trigger, /logging\s*=\s*"GCS_ONLY"/);
  assert.match(trigger, /logs_bucket\s*=\s*"gs:\/\/\$\{google_storage_bucket\.ci_logs\[0\]\.name\}"/);
  assert.match(trigger, /^\s*test -f config\/mattermost-users\.yaml\n\s*pnpm vg config check$/m);
  const grants = [...allTf().matchAll(/google_service_account\.ci(\[0\])?\.(member|email)/g)];
  assert.equal(grants.length, 1, "vg-ci-build への付与はログのバケットの 1 か所だけ");
  const logGrant = block(src, 'resource "google_storage_bucket_iam_member" "ci_logs"');
  assert.match(logGrant, /bucket\s*=\s*google_storage_bucket\.ci_logs\[0\]\.name/);
  assert.match(logGrant, /toset\(\["roles\/storage\.objectAdmin", "roles\/storage\.legacyBucketReader"\]\)/);
  assert.match(trigger, /comment_control\s*=\s*"COMMENTS_ENABLED_FOR_EXTERNAL_CONTRIBUTORS_ONLY"/, "書けない人の PR は /gcbrun まで動かさない");
  assert.doesNotMatch(trigger, /^\s*include_build_logs\s*=/m, "GitHub にログを送ると vg-ci-build に logging.viewer が要る");
  const legacy = block(src, 'resource "google_project_iam_member_remove" "cloudbuild_legacy"');
  assert.match(legacy, /role\s*=\s*"roles\/cloudbuild\.builds\.builder"/);
  assert.match(legacy, /@cloudbuild\.gserviceaccount\.com/);
});

test("ci が null の環境では、Cloud Build の CI のリソースを 1 つも作らない", () => {
  const src = tf("ci.tf");
  const resources = [...src.matchAll(/^resource "([^"]+)" "([^"]+)" \{$/gm)].map((m) => `resource "${m[1]}" "${m[2]}"`);
  assert.ok(resources.length >= 7);
  for (const header of resources) {
    assert.match(block(src, header), /^\s*(count\s*=\s*local\.ci_count|for_each\s*=\s*var\.ci == null \? toset\(\[\]\))/m, header);
  }
  assert.match(src, /ci_count\s*=\s*var\.ci == null \? 0 : 1/);
});

test("Terraform・tfvars の例・push-image.sh が案内する runbook の節がある", () => {
  const runbook = readFileSync(join(infraDir, "..", "docs", "runbook.md"), "utf8");
  const headings = new Set([...runbook.replace(/^```[\s\S]*?^```$/gm, "").matchAll(/^#+ (.+)$/gm)].map((m) => m[1]));
  const sources = [allTf(), tf("terraform.tfvars.example"), readFileSync(join(infraDir, "..", "scripts", "push-image.sh"), "utf8")].join("\n");
  const names = [...sources.matchAll(/docs\/runbook\.md[^「\n]{0,8}「([^」]+)」/g)].map((m) => m[1]);
  assert.ok(names.includes("vg-web に独自ドメインを付ける"));
  for (const name of names) assert.ok(headings.has(name), name);
});

test("static_egress_slots は既定が空で、作っていない枠を拒み、空なら出口のリソースを 1 つも作らない", () => {
  const variable = block(tf("variables.tf"), 'variable "static_egress_slots"');
  assert.match(variable, /^\s*type\s*=\s*map\(set\(string\)\)$/m);
  assert.match(variable, /^\s*default\s*=\s*\{\}$/m);
  assert.match(variable, /^\s*nullable\s*=\s*false$/m);
  assert.match(variable, /^\s*condition\s*=\s*length\(setsubtract\(keys\(var\.static_egress_slots\), local\.slots\)\) == 0$/m);
  const egress = tf("egress.tf");
  assert.match(egress, /^\s*egress_count\s*=\s*length\(var\.static_egress_slots\) == 0 \? 0 : 1$/m);
  const headers = [...egress.matchAll(/^resource "[^"]+" "[^"]+"/gm)].map((m) => m[0]);
  assert.equal(headers.length, 6);
  for (const h of headers) assert.match(block(egress, h), /^\s*count\s*=\s*local\.egress_count$/m, h);
  assert.equal([...allTf().matchAll(/"compute\.googleapis\.com"/g)].length, 1, "Compute Engine の API は、使う環境でだけ有効にする");
});

test("固定の IP から出るのは static_egress_slots に書いた枠の撮影ジョブだけで、全ての通信を VPC に通し、NAT ができてから切り替える", () => {
  const run = tf("run.tf");
  assert.match(run, /^\s*"vg-ops" = \{.*\begress = false, memory = "2Gi" \}$/m);
  assert.match(run, /^\s*"vg-ingest" = \{.*\begress = false, memory = "2Gi" \}$/m);
  assert.match(run, /"vg-cap-\$\{s\}" => \{.*\begress = contains\(keys\(var\.static_egress_slots\), s\), memory = "4Gi" \}/);
  const jobs = block(run, 'resource "google_cloud_run_v2_job" "jobs"');
  assert.match(
    jobs,
    /dynamic "vpc_access" \{\s*for_each = each\.value\.egress \? \[1\] : \[\]\s*content \{\s*egress = "ALL_TRAFFIC"\s*network_interfaces \{\s*network\s*=\s*google_compute_network\.egress\[0\]\.id\s*subnetwork\s*=\s*google_compute_subnetwork\.egress\[0\]\.id\s*\}/,
  );
  assert.match(jobs, /for_each = each\.value\.egress \? \[1\] : \[\]\s*content \{\s*name\s*=\s*"VG_STATIC_EGRESS"\s*value\s*=\s*"1"/);
  assert.match(jobs, /for_each = each\.value\.egress \? \[1\] : \[\]\s*content \{\s*name\s*=\s*"VG_STATIC_EGRESS_ORIGINS"\s*value\s*=\s*join\(",", sort\(var\.static_egress_slots\[trimprefix\(each\.key, "vg-cap-"\)\]\)\)/);
  assert.match(jobs, /^\s*depends_on\s*=\s*\[[^\]]*\bgoogle_compute_router_nat\.egress\b[^\]]*\]$/m);
  assert.equal([...allTf().matchAll(/dynamic "vpc_access"|^\s*vpc_access \{/gm)].length, 1);
});

test("撮影ジョブは、Terraform が渡す VG_STATIC_EGRESS=1 のときだけ、config.json を読む前に GCS へつながるのを待つ", () => {
  const main = readFileSync(join(import.meta.dirname, "../../packages/capture/src/main.ts"), "utf8");
  assert.match(main, /const egressWait = process\.env\.VG_STATIC_EGRESS === "1" \? waitForEgress : undefined;/);
  // ファイル全体で探さないのは、設定の世代を読む処理にも同じ呼び出しがあり、撮影の読み取りの順を確かめたことにならないため
  const capture = main.slice(main.indexOf("async function capture("));
  const wait = capture.indexOf('await egressWait("https://storage.googleapis.com")');
  assert.match(capture, /if \(target\.kind === "gcp" && egressWait && !\(await egressWait\(/, "手元では GCS を待たない");
  const order = [capture.indexOf("= platformConfig()"), wait, capture.indexOf("await openPlatform("), capture.indexOf("await readRequired(")];
  assert.ok(order.every((at, i) => at > (order[i - 1] ?? -1)), `設定の検査・待ち・プロジェクトの取得・読み取りの順: ${order.join(", ")}`);
  assert.match(capture, /await readRequired\(store, captureConfigPath\(slot, runId\), CONFIG_MAX_BYTES, generation\)/, "prepare が記録した世代だけを読む");
  assert.match(main, /runCaptureJob\(\{.*\begressWait\b.*\}\)/, "サイトへの待ちも runCaptureJob に渡す");
  assert.match(main, /const egressOrigins = egressWait && \(process\.env\.VG_STATIC_EGRESS_ORIGINS \?\? ""\)\.split\(","\);/);
  assert.match(main, /runCaptureJob\(\{.*\begressOrigins\b.*\}\)/, "撮ってよい origin も runCaptureJob に渡す");
});

test("待ちの上限を付けて Cloud Storage を使うのは、撮影ジョブの読み書きと、通知に添付する画像の読み取りだけ", () => {
  const main = readFileSync(join(import.meta.dirname, "../../packages/capture/src/main.ts"), "utf8");
  assert.deepEqual([...main.matchAll(/platform\.blobs\(\{ bounded: true \}\)\.(\w+)/g)].map((m) => m[1]), ["artifacts", "capture"]);
  assert.match(main, /^    artifacts: platform\.blobs\(\{ bounded: true \}\)\.artifacts,$/m);
  for (const f of ["web/src/app.ts", "capture/src/rediff.ts"]) assert.doesNotMatch(readFileSync(join(import.meta.dirname, "../../packages", f), "utf8"), /bounded/, f);
});

test("固定の IP をやめるとき、撮影ジョブを VPC から離してから出口のリソースを消す", () => {
  for (const t of ["network", "subnetwork", "router", "router_nat"]) {
    assert.match(block(tf("egress.tf"), `resource "google_compute_${t}" "egress"`), /^\s*create_before_destroy\s*=\s*true$/m, t);
  }
});

test("出口の VPC には、撮影ジョブが届く内部の宛先も、受信を許す規則も置かない", () => {
  const all = allTf();
  assert.deepEqual([...all.matchAll(/resource "(google_compute_[^"]+)"/g)].map((m) => m[1]).sort(), [
    "google_compute_address", "google_compute_network", "google_compute_router", "google_compute_router_nat", "google_compute_subnetwork",
  ]);
  assert.doesNotMatch(all, /google_vpc_access_connector|google_service_networking_connection|google_network_connectivity_|^module "/m);
  // 同じプロジェクトの VPC からの要求は内部扱いになるので、ingress の制限を守りに使わない
  assert.deepEqual([...all.matchAll(/^\s*ingress\s*=\s*"([^"]+)"$/gm)].map((m) => m[1]), ["INGRESS_TRAFFIC_ALL"]);
  assert.match(block(tf("egress.tf"), 'resource "google_compute_network" "egress"'), /^\s*auto_create_subnetworks\s*=\s*false$/m);
});

test("出口のサブネットは RFC 1918 の /26 以上で、Google の API への通信を NAT に通さない", () => {
  const subnet = block(tf("egress.tf"), 'resource "google_compute_subnetwork" "egress"');
  assert.match(subnet, /^\s*private_ip_google_access\s*=\s*true$/m);
  const cidr = /^\s*ip_cidr_range\s*=\s*"(\d+)\.(\d+)\.\d+\.\d+\/(\d+)"$/m.exec(subnet);
  assert.ok(cidr);
  const [a, b, prefix] = cidr.slice(1).map(Number) as [number, number, number];
  assert.ok(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
  assert.ok(prefix <= 26);
});

test("NAT は出口のサブネットだけを、手で割り当てた 1 つの IP から出し、IP は plan で削除を止め、output に出す", () => {
  const egress = tf("egress.tf");
  const nat = block(egress, 'resource "google_compute_router_nat" "egress"');
  assert.match(nat, /nat_ip_allocate_option\s*=\s*"MANUAL_ONLY"/);
  assert.match(nat, /nat_ips\s*=\s*\[google_compute_address\.egress\[0\]\.self_link\]/);
  assert.match(nat, /source_subnetwork_ip_ranges_to_nat\s*=\s*"LIST_OF_SUBNETWORKS"/);
  assert.deepEqual([...nat.matchAll(/subnetwork \{\s*name\s*=\s*(\S+)/g)].map((m) => m[1]), ["google_compute_subnetwork.egress[0].id"]);
  assert.match(nat, /filter\s*=\s*"ERRORS_ONLY"/);
  assert.match(nat, /enable_dynamic_port_allocation\s*=\s*true/);
  assert.match(nat, /enable_endpoint_independent_mapping\s*=\s*false/);
  assert.match(nat, /min_ports_per_vm\s*=\s*1024$/m);
  assert.match(nat, /max_ports_per_vm\s*=\s*65536$/m);
  assert.match(nat, /tcp_time_wait_timeout_sec\s*=\s*30$/m);
  assert.match(block(egress, 'resource "google_compute_address" "egress"'), /prevent_destroy\s*=\s*true/);
  assert.match(block(egress, 'output "static_egress_ip"'), /value\s*=\s*one\(google_compute_address\.egress\[\*\]\.address\)/);
});

test("出口のリソースと既定の SA の editor の削除は、Compute Engine の API の有効化の後にする", () => {
  for (const name of ["google_compute_network", "google_compute_address"]) {
    assert.match(block(tf("egress.tf"), `resource "${name}" "egress"`), /^\s*depends_on\s*=\s*\[google_project_service\.compute\]$/m, name);
  }
  assert.match(block(tf("iam.tf"), 'resource "google_project_iam_member_remove" "compute_default_editor"'), /^\s*depends_on\s*=\s*\[[^\]]*\bgoogle_project_service\.compute\b[^\]]*\]$/m);
});

// ---- 枠 ----

test("撮影ジョブ・サービスアカウント・フォルダ・シークレットは、サイトの設定を読まずに、枠ごとに作る", () => {
  const all = allTf();
  assert.doesNotMatch(all, /local\.site_ids|local\.sites\b|fileset\(|yamldecode\(|static_egress_sites/);
  assert.match(tf("main.tf"), /^\s*slots\s*=\s*toset\(\[for i in range\(1, var\.capture_slots \+ 1\) : format\("s%02d", i\)\]\)$/m);
  for (const header of [
    'resource "google_service_account" "cap"', 'resource "google_storage_managed_folder" "capture_in"', 'resource "google_storage_managed_folder" "capture_out"',
    'resource "google_storage_managed_folder_iam_policy" "cap_in"', 'resource "google_storage_managed_folder_iam_policy" "cap_out"',
    'resource "google_secret_manager_secret" "slot_basic"',
  ]) assert.match(block(all, header), /^\s*for_each\s*=\s*local\.slots$/m, header);
  assert.match(tf("run.tf"), /for s in local\.slots : "vg-cap-\$\{s\}"/);
});

test("枠の数は 1〜50 の整数で、既定は 10", () => {
  const variable = block(tf("variables.tf"), 'variable "capture_slots"');
  assert.match(variable, /^\s*default\s*=\s*10$/m);
  assert.match(variable, /^\s*nullable\s*=\s*false$/m);
  assert.match(variable, /^\s*condition\s*=\s*var\.capture_slots >= 1 && var\.capture_slots <= 50 && floor\(var\.capture_slots\) == var\.capture_slots$/m);
});

test("撮影ジョブが読めるのは、自分の枠の名前で始まるシークレットだけ", () => {
  const grant = block(tf("iam.tf"), 'resource "google_project_iam_member" "cap_secrets"');
  assert.match(grant, /setproduct\(local\.slots, \["roles\/secretmanager\.secretAccessor", "roles\/secretmanager\.viewer"\]\)/);
  assert.ok(grant.includes('expression = "resource.name.startsWith(\\"projects/${local.project_number}/secrets/vg-${each.value.slot}-\\")"'));
});

test("枠の Basic 認証のシークレットは入れ物だけを作り、値と一緒に書く annotation の差を無視する", () => {
  const secret = block(tf("slots.tf"), 'resource "google_secret_manager_secret" "slot_basic"');
  assert.match(secret, /^\s*secret_id\s*=\s*"vg-\$\{each\.key\}-prod-basic"$/m);
  assert.match(secret, /user_managed \{\s*replicas \{\s*location = local\.region/);
  assert.match(secret, /^\s*ignore_changes\s*=\s*\[annotations\]$/m);
  assert.doesNotMatch(allTf(), /resource "google_secret_manager_secret_version"/);
});

test("vg-web は、枠の本番の Basic 認証のシークレットだけに、値を読めない形で書ける。secrets.update を持つ付与はこれだけ", () => {
  const iam = tf("iam.tf");
  const role = block(iam, 'resource "google_project_iam_custom_role" "web_site_secret_writer"');
  assert.deepEqual([...role.matchAll(/"(secretmanager\.[\w.]+)"/g)].map((m) => m[1]).sort(), [
    "secretmanager.secrets.get", "secretmanager.secrets.update", "secretmanager.versions.add", "secretmanager.versions.disable", "secretmanager.versions.list",
  ]);
  const grant = block(iam, 'resource "google_secret_manager_secret_iam_member" "web_slot_basic"');
  assert.match(grant, /^\s*for_each\s*=\s*google_secret_manager_secret\.slot_basic$/m);
  assert.match(grant, /^\s*secret_id\s*=\s*each\.value\.id$/m);
  assert.match(grant, /^\s*member\s*=\s*google_service_account\.web\.member$/m);
  assert.equal([...allTf().matchAll(/custom_role\.web_site_secret_writer/g)].length, 1, "このロールの付与は 1 か所だけ");
  assert.equal([...allTf().matchAll(/"secretmanager\.secrets\.update"/g)].length, 1);
});

test("vg-web への付与は、ここに並べたものだけ。定義済みのロールで secrets.update を渡す付与も、ここに現れる", () => {
  const grants = allTf().split(/^\}$/m).flatMap((b) => {
    const uses = [...b.matchAll(/^.*google_service_account\.web\b.*$/gm)].map(([line]) => line.trim().replace(/\s+/g, " "));
    const header = /^resource "([^"]+)" "([^"]+)" \{$/m.exec(b);
    if (header === null) return uses;
    const role = /^\s*role\s*=\s*(.+)$/m.exec(b)?.[1];
    return uses.map((line) => `${header[1]}.${header[2]}: ${line}${role === undefined ? "" : `, role = ${role}`}`);
  });
  const member = "member = google_service_account.web.member";
  assert.deepEqual(grants.sort(), [
    `"web/artifacts" = { bucket = google_storage_bucket.artifacts.name, ${member}, role = "roles/storage.objectViewer" }`,
    `"web/baselines" = { bucket = google_storage_bucket.baselines.name, ${member}, role = "roles/storage.objectAdmin" }`,
    `"web/datastore.user" = { ${member}, role = "roles/datastore.user" }`,
    `"web/workflows.invoker" = { ${member}, role = "roles/workflows.invoker" }`,
    "google_cloud_run_v2_service.web: service_account = google_service_account.web.email",
    `google_secret_manager_secret_iam_member.token_web: ${member}, role = "roles/secretmanager.secretAccessor"`,
    `google_secret_manager_secret_iam_member.web_login: ${member}, role = "roles/secretmanager.secretAccessor"`,
    `google_secret_manager_secret_iam_member.web_slot_basic: ${member}, role = google_project_iam_custom_role.web_site_secret_writer.id`,
    `google_secret_manager_secret_iam_member.webhook_web: ${member}, role = "roles/secretmanager.secretAccessor"`,
    `google_storage_bucket_iam_member.web_config: ${member}, role = each.value.role`,
    `google_storage_bucket_iam_member.web_config_switch: ${member}, role = "roles/storage.objectUser"`,
  ].sort());
  assert.doesNotMatch(allTf(), /serviceAccount:(vg-web|\$\{local\.web_name\})@/, "メールアドレスを組み立てた付与で、上の一覧から漏らさない");
});

test("vg-web は、config の世代を読んで作れるが、書き換えられるのは sites/active だけ", () => {
  const grant = block(tf("iam.tf"), 'resource "google_storage_bucket_iam_member" "web_config"');
  const objects = "projects/_/buckets/${google_storage_bucket.config.name}/objects/sites/";
  const rows = [...grant.matchAll(/role = "([^"]+)", expression = "(.*)" \}$/gm)].map((m) => [m[1], m[2]?.replaceAll('\\"', '"')]);
  assert.deepEqual(rows, [
    ["roles/storage.objectViewer", `resource.name.startsWith("${objects}")`],
    ["roles/storage.objectCreator", `resource.name.startsWith("${objects}")`],
  ]);
  assert.match(grant, /^\s*expression = each\.value\.expression$/m);
  assert.doesNotMatch(grant, /depends_on/, "読み取りを待たせると、apply のあいだ画面が設定を読めない");
  const change = block(tf("iam.tf"), 'resource "google_storage_bucket_iam_member" "web_config_switch"');
  assert.match(change, /^\s*role\s*=\s*"roles\/storage\.objectUser"$/m);
  assert.equal(/^\s*expression = "(.*)"$/m.exec(change)?.[1]?.replaceAll('\\"', '"'), `resource.name == "${objects}active"`);
  assert.match(change, /^\s*depends_on = \[google_cloud_run_v2_job\.jobs, google_workflows_workflow\.vg_run\]$/m, "使い道を確かめる撮影ジョブに替えてから、切り替えられるようにする");
  assert.doesNotMatch(tf("iam.tf"), /"web\/config"/, "条件の無い付与を残さない");
  assert.equal([...allTf().replace(tf("audit.tf"), "").matchAll(/google_storage_bucket\.config\.name/g)].length, 6, "config バケットへの付与は、vg-ops の読み取りと、上の 3 つだけ");
  assert.equal([...allTf().matchAll(/google_secret_manager_secret\.slot_basic/g)].length, 1, "枠のシークレットへの付与は、次のテストの 1 つだけ");
  const roles = [...tf("iam.tf").matchAll(/^\s*"web\/[^"]+"\s*=\s*\{ member = [^}]*role = ([^}]+?) \}$/gm)].map((m) => m[1]);
  assert.deepEqual(roles, ['"roles/datastore.user"', '"roles/workflows.invoker"'], "プロジェクト単位の付与");
});

test("config バケットは、消された世代を 7 日のあいだ戻せる", () => {
  assert.match(block(tf("main.tf"), 'resource "google_storage_bucket" "config"'), /retention_duration_seconds = 604800/);
});

test("枠の名前の一覧は vg-ops と vg-web に、固定の IP の枠は vg-web だけに、あるときだけ渡す", () => {
  const run = tf("run.tf");
  const [jobs, web] = [block(run, 'resource "google_cloud_run_v2_job" "jobs"'), block(run, 'resource "google_cloud_run_v2_service" "web"')];
  assert.match(jobs, /for_each = each\.key == "vg-ops" \? \[1\] : \[\]\s*content \{\s*name\s*=\s*"VG_CAPTURE_SLOTS"\s*value\s*=\s*local\.slots_env/);
  assert.match(web, /name\s*=\s*"VG_CAPTURE_SLOTS"\s*value\s*=\s*local\.slots_env/);
  assert.match(web, /for_each = length\(var\.static_egress_slots\) == 0 \? \[\] : \[1\]\s*content \{\s*name\s*=\s*"VG_STATIC_EGRESS_SLOTS"/);
  assert.match(run, /^\s*slots_env\s*=\s*join\(",", sort\(local\.slots\)\)$/m);
  assert.equal([...allTf().matchAll(/"VG_STATIC_EGRESS_SLOTS"/g)].length, 1);
});

test("完了確認が、始めた日のサイトを外す境の時刻は、毎日の見守りの時刻と同じ", () => {
  const store = readFileSync(join(import.meta.dirname, "../../packages/shared/src/store.ts"), "utf8");
  const hour = /^const DAILY_AT_MS = (\d+) \* 60 \* 60 \* 1000;$/m.exec(store)?.[1];
  assert.match(tf("main.tf"), new RegExp(`^\\s*"vg-daily"\\s*=\\s*\\{ schedule = "0 ${hour} \\* \\* \\*"`, "m"));
});

test("どのジョブも 1 vCPU で、メモリはジョブごとの値（撮影ジョブ 4Gi、vg-ops・vg-ingest 2Gi）を使う", () => {
  assert.match(tf("run.tf"), /limits = \{ cpu = "1", memory = each\.value\.memory \}/);
});
