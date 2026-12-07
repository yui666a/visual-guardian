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

test("監査ログの sink は、vg-web と vg-ops の承認・デプロイ記録の行と、SA の借用の Data Access 監査ログを、それぞれ括弧でくくって OR でつなぐ", () => {
  const audit = tf("audit.tf");
  assert.match(audit, /^\s*filter\s*=\s*"\(\$\{local\.audit_app\}\) OR \(\$\{local\.audit_sa_use\}\)"$/m);
  const app =
    '(jsonPayload.event=\\"approval\\" OR jsonPayload.event=\\"deployment\\") AND ' +
    '((resource.type=\\"cloud_run_revision\\" AND resource.labels.service_name=\\"${local.web_name}\\") OR ' +
    '(resource.type=\\"cloud_run_job\\" AND resource.labels.job_name=\\"vg-ops\\"))';
  assert.match(audit, new RegExp(`^\\s*audit_app\\s*=\\s*"${escape(app)}"$`, "m"));
  const run = tf("run.tf");
  assert.match(run, /^\s*web_name\s*=\s*"vg-web"$/m);
  assert.match(block(run, 'resource "google_cloud_run_v2_service" "web"'), /^\s*name\s*=\s*local\.web_name$/m);
  assert.match(run, /^\s*"vg-ops" = \{/m);
  assert.match(block(run, 'resource "google_cloud_run_v2_job" "jobs"'), /^\s*name\s*=\s*each\.key$/m);
  const saUse =
    'logName=\\"projects/${var.project_id}/logs/cloudaudit.googleapis.com%2Fdata_access\\" AND ' +
    'protoPayload.serviceName=\\"iamcredentials.googleapis.com\\"';
  assert.match(audit, new RegExp(`^\\s*audit_sa_use\\s*=\\s*"${escape(saUse)}"$`, "m"));
});

test("IAM API の Data Access 監査ログの DATA_READ を有効にする", () => {
  const config = block(tf("audit.tf"), 'resource "google_project_iam_audit_config" "iam"');
  assert.match(config, /service\s*=\s*"iam\.googleapis\.com"/);
  assert.match(config, /log_type\s*=\s*"DATA_READ"/);
  assert.doesNotMatch(config, /exempted_members/);
  assert.equal([...config.matchAll(/audit_log_config \{/g)].length, 1);
  assert.equal([...allTf().matchAll(/resource "google_project_iam_audit_config"/g)].length, 1);
});

test("撮影ジョブは自サイトの in/ を読むだけで、out/ には読み取りと作成だけを持つ", () => {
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

test("結果画面の URL は vg-ops の Job にだけ、vg-web の uri を渡す", () => {
  const run = tf("run.tf");
  assert.match(
    run,
    /for_each = each\.key == "vg-ops" \? \[1\] : \[\]\s*content \{\s*name\s*=\s*"VG_WEB_URL"\s*value\s*=\s*google_cloud_run_v2_service\.web\.uri\s*\}/,
  );
  assert.equal([...run.matchAll(/VG_WEB_URL/g)].length, 1);
});

test("capture の managed folder の前の _member は、destroy せずに state から外すだけにする", () => {
  const iam = tf("iam.tf");
  for (const name of ["cap_in_viewer", "cap_out"]) {
    assert.match(
      iam,
      new RegExp(`removed \\{\\s*from = google_storage_managed_folder_iam_member\\.${name}\\s*lifecycle \\{\\s*destroy = false\\s*\\}\\s*\\}`),
    );
  }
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
