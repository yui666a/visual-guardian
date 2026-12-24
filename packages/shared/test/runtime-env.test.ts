import assert from "node:assert/strict";
import { test } from "node:test";
import { slotSchema } from "../src/config.ts";
import { taskIdentity } from "../src/runtime-env.ts";
import { captureJobName } from "../src/store.ts";

const cloudRun = { CLOUD_RUN_JOB: "vg-cap-s03", CLOUD_RUN_EXECUTION: "vg-cap-s03-x1", CLOUD_RUN_TASK_INDEX: "3" };

test("Cloud Run が入れる環境変数だけのときは、ジョブ名から枠を、ほかはそのままの値を取る", () => {
  assert.deepEqual(taskIdentity(cloudRun), { slot: "s03", execution: "vg-cap-s03-x1", taskIndex: "3" });
});

test("実行を起動・取り消す側が組み立てる撮影ジョブの名前から、同じ枠を取り出せる", () => {
  assert.equal(taskIdentity({ CLOUD_RUN_JOB: captureJobName("s03") }).slot, "s03");
});

test("VG_* があれば Cloud Run の値より優先し、無いものだけを Cloud Run の値で補う", () => {
  assert.deepEqual(taskIdentity({ ...cloudRun, VG_SLOT: "s05", VG_JOB_EXECUTION: "local-1", VG_TASK_INDEX: "0" }), { slot: "s05", execution: "local-1", taskIndex: "0" });
  assert.deepEqual(taskIdentity({ ...cloudRun, VG_JOB_EXECUTION: "local-1" }), { slot: "s03", execution: "local-1", taskIndex: "3" });
});

test("VG_* が空文字なら、Cloud Run の値に戻らずに空文字のまま返す", () => {
  assert.deepEqual(taskIdentity({ ...cloudRun, VG_SLOT: "", VG_JOB_EXECUTION: "", VG_TASK_INDEX: "" }), { slot: "", execution: "", taskIndex: "" });
});

test("どちらも無いか、撮影ジョブの名前でなければ、枠は無い", () => {
  assert.deepEqual(taskIdentity({}), { slot: undefined, execution: undefined, taskIndex: undefined });
  for (const job of ["vg-ingest", "vg-ops", "xvg-cap-s03"]) assert.equal(taskIdentity({ CLOUD_RUN_JOB: job }).slot, undefined, job);
});

test("撮影ジョブの名前から取った枠は、s と 2 桁の数だけが枠の検査を通る", () => {
  const passes = (rest: string) => slotSchema.safeParse(taskIdentity({ CLOUD_RUN_JOB: `vg-cap-${rest}` }).slot).success;
  for (const id of ["s01", "s99"]) assert.equal(passes(id), true, id);
  for (const id of ["", "corp", "s1", "s001", "S01", "s01/x", "..", "s01\n"]) assert.equal(passes(id), false, JSON.stringify(id));
});
