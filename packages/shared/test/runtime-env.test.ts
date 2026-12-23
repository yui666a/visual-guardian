import assert from "node:assert/strict";
import { test } from "node:test";
import { idSchema } from "../src/config.ts";
import { taskIdentity } from "../src/runtime-env.ts";
import { captureJobName } from "../src/store.ts";

const cloudRun = { CLOUD_RUN_JOB: "vg-cap-corp", CLOUD_RUN_EXECUTION: "vg-cap-corp-x1", CLOUD_RUN_TASK_INDEX: "3" };

test("Cloud Run が入れる環境変数だけのときは、ジョブ名からサイト id を、ほかはそのままの値を取る", () => {
  assert.deepEqual(taskIdentity(cloudRun), { siteId: "corp", execution: "vg-cap-corp-x1", taskIndex: "3" });
});

test("実行を起動・取り消す側が組み立てる撮影ジョブの名前から、同じサイト id を取り出せる", () => {
  assert.equal(taskIdentity({ CLOUD_RUN_JOB: captureJobName("corp") }).siteId, "corp");
});

test("VG_* があれば Cloud Run の値より優先し、無いものだけを Cloud Run の値で補う", () => {
  assert.deepEqual(taskIdentity({ ...cloudRun, VG_SITE_ID: "biz", VG_JOB_EXECUTION: "local-1", VG_TASK_INDEX: "0" }), { siteId: "biz", execution: "local-1", taskIndex: "0" });
  assert.deepEqual(taskIdentity({ ...cloudRun, VG_JOB_EXECUTION: "local-1" }), { siteId: "corp", execution: "local-1", taskIndex: "3" });
});

test("VG_* が空文字なら、Cloud Run の値に戻らずに空文字のまま返す", () => {
  assert.deepEqual(taskIdentity({ ...cloudRun, VG_SITE_ID: "", VG_JOB_EXECUTION: "", VG_TASK_INDEX: "" }), { siteId: "", execution: "", taskIndex: "" });
});

test("どちらも無いか、撮影ジョブの名前でなければ、サイト id は無い", () => {
  assert.deepEqual(taskIdentity({}), { siteId: undefined, execution: undefined, taskIndex: undefined });
  for (const job of ["vg-ingest", "vg-ops", "xvg-cap-corp"]) assert.equal(taskIdentity({ CLOUD_RUN_JOB: job }).siteId, undefined, job);
});

test("撮影ジョブの名前から取ったサイト id は、英小文字と数字の 1〜20 文字だけが id の検査を通る", () => {
  const passes = (rest: string) => idSchema.safeParse(taskIdentity({ CLOUD_RUN_JOB: `vg-cap-${rest}` }).siteId).success;
  for (const id of ["a", "corp2", "a".repeat(20)]) assert.equal(passes(id), true, id);
  for (const id of ["", "a".repeat(21), "A", "a-b", "a/b", "..", "a\n"]) assert.equal(passes(id), false, JSON.stringify(id));
});
