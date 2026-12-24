import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { RUN_INPUT_KEYS, RUN_INPUT_PATTERNS } from "../../packages/shared/src/run-input.ts";
import { rejected } from "../../packages/shared/test/run-input-cases.ts";

// yaml をルートの依存に足さないのは、ルートの package.json は開発の道具だけを持ち、yaml は packages/shared の依存にあるため
const { parse } = createRequire(join(import.meta.dirname, "../../packages/shared/package.json"))("yaml") as {
  parse(src: string): unknown;
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const asObj = (v: unknown): Obj => (isObj(v) ? v : {});
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const source = readFileSync(join(import.meta.dirname, "../../infra/workflows/vg-run.yaml"), "utf8");
const workflow = asObj(parse(source));
const subworkflows = Object.keys(workflow);

type Body = { sub: string; step: string | null; body: Obj; inLoop: boolean };

function bodies(sub: string): Body[] {
  const out: Body[] = [];
  const steps = (list: unknown, inLoop: boolean): void => {
    for (const s of asList(list)) {
      const [name, body] = Object.entries(asObj(s))[0] ?? [];
      if (name === undefined) continue;
      visit(name, asObj(body), inLoop);
    }
  };
  const visit = (step: string | null, body: Obj, inLoop: boolean): void => {
    out.push({ sub, step, body, inLoop });
    steps(body.steps, inLoop);
    if (isObj(body.try)) {
      if (body.try.steps) steps(body.try.steps, inLoop);
      else visit(null, body.try, inLoop);
    }
    steps(asObj(body.except).steps, inLoop);
    steps(asObj(body.for).steps, true);
    const parallel = asObj(body.parallel);
    steps(asObj(parallel.for).steps, true);
    for (const b of asList(parallel.branches)) for (const v of Object.values(asObj(b))) steps(asObj(v).steps, true);
    for (const c of asList(body.switch)) visit(null, asObj(c), inLoop);
  };
  steps(asObj(workflow[sub]).steps, false);
  return out;
}
const all = subworkflows.flatMap(bodies);

const strings = (v: unknown): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : isObj(v) ? Object.values(v).flatMap(strings) : [];
const expr = (s: string): string | null => (s.startsWith("${") && s.endsWith("}") ? s.slice(2, -1) : null);
const exprsOf = (sub: string): string[] =>
  strings(asObj(workflow[sub]).steps).flatMap((s) => expr(s) ?? []).concat(assignKeys(sub).flatMap((k) => k.match(/\[(.*)\]/)?.[1] ?? []));
const assignKeys = (sub: string): string[] =>
  bodies(sub).flatMap(({ body }) => asList(body.assign).flatMap((a) => Object.keys(asObj(a))));
const withoutStrings = (e: string): string => e.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
const callArgsOf = (code: string, fn: string): string[][] => {
  const out: string[][] = [];
  for (let i = code.indexOf(`${fn}(`); i >= 0; i = code.indexOf(`${fn}(`, i + 1)) {
    const args: string[] = [];
    let depth = 0;
    let start = i + fn.length + 1;
    for (let j = start; j < code.length; j++) {
      const ch = code[j]!;
      if ("([{".includes(ch)) depth++;
      else if (depth > 0 && ")]}".includes(ch)) depth--;
      else if (depth === 0 && (ch === "," || ch === ")")) {
        args.push(code.slice(start, j).trim());
        start = j + 1;
        if (ch === ")") break;
      }
    }
    out.push(args);
  }
  return out;
};

const calls = (name: string): Body[] => all.filter(({ body }) => body.call === name);
const callArgs = (name: string): Obj[] => calls(name).map(({ body }) => asObj(body.args));
const tryCalls = (body: Obj): string[] => {
  const t = asObj(body.try);
  return t.steps ? asList(t.steps).flatMap((s) => Object.values(asObj(s)).map((b) => String(asObj(b).call))) : [String(t.call)];
};
const tryOf = (sub: string, call: string): Body | undefined => bodies(sub).find(({ body }) => tryCalls(body).includes(call));

test("YAML として読め、各 subworkflow が steps を持ち、main の引数は input だけ", () => {
  assert.ok(subworkflows.includes("main"));
  for (const sub of subworkflows) assert.ok(Array.isArray(asObj(workflow[sub]).steps), sub);
  assert.deepEqual(asObj(workflow.main).params, ["input"]);
});

test("ステップ名は subworkflow の中で重複せず、next の行き先がある", () => {
  for (const sub of subworkflows) {
    const names = bodies(sub).flatMap(({ step }) => step ?? []);
    assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), [], sub);
    for (const { body } of bodies(sub)) {
      if (typeof body.next !== "string") continue;
      assert.ok(["end", "break", "continue", ...names].includes(body.next), `${sub}: next ${body.next}`);
    }
  }
});

const CONNECTORS = [
  "sys.log",
  "sys.sleep",
  "googleapis.run.v2.projects.locations.jobs.run",
  "googleapis.run.v2.projects.locations.jobs.executions.get",
  "googleapis.run.v2.projects.locations.jobs.executions.cancel",
  "googleapis.firestore.v1.projects.databases.documents.get",
  "googleapis.firestore.v1.projects.databases.documents.patch",
  "googleapis.firestore.v1.projects.databases.documents.beginTransaction",
  "googleapis.firestore.v1.projects.databases.documents.commit",
  "googleapis.firestore.v1.projects.databases.documents.rollback",
];
const FUNCTIONS = [
  "default", "get_type", "len", "keys", "not", "if", "string", "int",
  "map.get", "list.concat", "text.match_regex", "text.split", "text.substring", "text.replace_all", "time.format", "sys.now", "sys.get_env",
];
const KEYWORDS = ["and", "or", "not", "in", "true", "false", "null"];

test("call の行き先は、定義した subworkflow か、使うと決めたコネクタと標準ライブラリだけ", () => {
  for (const { sub, body } of all) {
    if (body.call === undefined) continue;
    assert.ok([...subworkflows, ...CONNECTORS].includes(String(body.call)), `${sub}: call ${body.call}`);
  }
});

test("式で呼ぶ関数は、使うと決めた標準ライブラリだけ", () => {
  for (const sub of subworkflows) {
    for (const e of exprsOf(sub)) {
      for (const [, fn] of withoutStrings(e).matchAll(/(?<![\w.])([A-Za-z_][\w.]*)\s*\(/g)) {
        if (KEYWORDS.includes(fn!)) continue;
        assert.ok(FUNCTIONS.includes(fn!), `${sub}: ${fn} in ${e}`);
      }
    }
  }
});

test("式で読む変数は、その subworkflow の params・assign・result・as・for で定義されている", () => {
  for (const sub of subworkflows) {
    const defined = new Set<string>();
    for (const p of asList(asObj(workflow[sub]).params)) defined.add(typeof p === "string" ? p : Object.keys(asObj(p))[0]!);
    for (const k of assignKeys(sub)) defined.add(k.match(/^[A-Za-z_]\w*/)![0]);
    for (const { body } of bodies(sub)) {
      if (typeof body.result === "string") defined.add(body.result);
      const as = asObj(body.except).as;
      if (typeof as === "string") defined.add(as);
      for (const f of [asObj(body.for), asObj(asObj(body.parallel).for)]) {
        if (typeof f.value === "string") defined.add(f.value);
        if (typeof f.index === "string") defined.add(f.index);
      }
    }
    const predicates = bodies(sub).flatMap(({ body }) => expr(String(asObj(body.retry).predicate)) ?? []);
    for (const e of exprsOf(sub)) {
      if (predicates.includes(e) && subworkflows.includes(e)) continue;
      const code = withoutStrings(e);
      for (const { 0: m, index } of code.matchAll(/(?<![\w.])[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/g)) {
        const root = m.split(".")[0]!;
        if (KEYWORDS.includes(root) || /^\s*\(/.test(code.slice(index + m.length))) continue;
        assert.ok(defined.has(root), `${sub}: ${root} in ${e}`);
      }
    }
  }
});

test("式は 400 文字以内、try の直下に for を置かず、loop と parallel の中で return しない", () => {
  for (const s of strings(workflow)) {
    const e = expr(s);
    if (e !== null) assert.ok(e.length <= 400, `${e.length} 文字: ${e.slice(0, 60)}`);
  }
  for (const { sub, step, body, inLoop } of all) {
    assert.ok(!(isObj(body.try) && "for" in body.try), `${sub}: ${step} の try の直下に for`);
    if (inLoop) assert.ok(!("return" in body), `${sub}: ${step ?? "switch"} が loop の中で return`);
  }
});

const PATTERNS: Record<string, { ok: string[]; ng: string[] }> = {
  sitePattern: { ok: ["corphp", "a1", "0abc", "x".repeat(20)], ng: ["", "A", "a_b", "a-b", "x".repeat(21), "abc\n", " abc"] },
  opsKeyPattern: { ok: ["ops-onboard-biz-1", `ops-${"a".repeat(66)}`], ng: ["ops-", `ops-${"a".repeat(67)}`, "ops-a_b", "ui-x", "ops-a b"] },
  uiKeyPattern: { ok: ["ui-123e4567-e89b-12d3-a456-426614174000"], ng: ["ui-123E4567-E89B-12D3-A456-426614174000", "ui-123", `ui-${"a".repeat(37)}`, "ops-1"] },
  releasePattern: { ok: ["0123456789abcdef0123456789abcdef01234567"], ng: ["0123456789ABCDEF0123456789ABCDEF01234567", "abc1234", `${"a".repeat(40)}\n`] },
  runIdPattern: { ok: ["daily-20261207-1", "ui-corphp-release-before-123e4567-e89b-12d3-a456-426614174000", "a".repeat(100)], ng: ["", "a".repeat(101), "a/b", "a_b", "a b"] },
  opsTriggeredPattern: { ok: ["ops:someone@example.com"], ng: ["someone@example.com", "ops:someone", "ops:a b@example.com", "ops:a@b@example.com", "ops:a\tb@example.com"] },
  uiTriggeredPattern: { ok: ["someone@example.com"], ng: ["someone", "a b@example.com", "a@b@example.com", "someone@example.com\n", "a\tb@example.com"] },
};

test("入力の検証の正規表現は ^…$ で囲まれ、正例を通し負例を拒む（JavaScript と RE2 で意味が変わらない書き方）", () => {
  const assigned = Object.assign({}, ...bodies("validate_input").flatMap(({ step, body }) => (step === "patterns" ? asList(body.assign) : []))) as Obj;
  assert.deepEqual(Object.keys(assigned).sort(), Object.keys(PATTERNS).sort());
  for (const [name, { ok, ng }] of Object.entries(PATTERNS)) {
    const src = String(assigned[name]);
    assert.match(src, /^\^.*\$$/, name);
    assert.doesNotMatch(src, /\\[sSdDwWbB]/, `${name}: JavaScript と RE2 で意味が違う文字クラスを使わない`);
    const re = new RegExp(src);
    for (const v of ok) assert.ok(re.test(v), `${name} は ${JSON.stringify(v)} を通す`);
    for (const v of ng) assert.ok(!re.test(v), `${name} は ${JSON.stringify(v)} を拒む`);
  }
  for (const a of callArgs("check_pattern")) assert.ok(expr(String(a.pattern))! in PATTERNS, JSON.stringify(a));
  for (const sub of subworkflows) {
    for (const e of exprsOf(sub)) {
      for (const [, re] of callArgsOf(withoutStrings(e), "text.match_regex")) assert.ok(re! in PATTERNS || (sub === "check_pattern" && re === "pattern"), `${sub}: ${e}`);
    }
  }
});

const KEYS: Record<string, { allowed: string[]; required: string[] }> = {
  daily: { allowed: ["kind", "env"], required: ["kind", "env"] },
  "daily-ops": { allowed: ["kind", "env", "idempotencyKey", "triggeredBy", "siteId", "acceptShrink"], required: ["kind", "env", "idempotencyKey", "triggeredBy"] },
  "release-before": { allowed: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy"], required: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy"] },
  "release-after": {
    allowed: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy", "releaseId", "beforeRunId"],
    required: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy", "releaseId", "beforeRunId"],
  },
  "update-before": { allowed: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy"], required: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy"] },
  "update-after": {
    allowed: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy", "beforeRunId"],
    required: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy", "beforeRunId"],
  },
  "check-daily": { allowed: ["kind", "env"], required: ["kind"] },
  unlock: { allowed: ["kind", "runId", "siteIds", "env", "assumeNotFoundEnded"], required: ["kind"] },
};

test("種類ごとに受け付けるキーと必須のキーは、計画 2.1-1 の表のとおり", () => {
  const assigned = Object.assign({}, ...bodies("validate_input").flatMap(({ step, body }) => (step === "keySets" ? asList(body.assign) : []))) as Obj;
  const sorted = (m: unknown): Record<string, string[]> =>
    Object.fromEntries(Object.entries(asObj(m)).map(([k, v]) => [k, asList(v).map(String).sort()]));
  assert.deepEqual(sorted(assigned.allowedKeys), sorted(Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, v.allowed]))));
  assert.deepEqual(sorted(assigned.requiredKeys), sorted(Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, v.required]))));
});

// ---- Workflows を通らない実行役の検証（packages/shared/src/run-input.ts）との照合 ----

const validateAssigned = (step: string): Obj => Object.assign({}, ...bodies("validate_input").flatMap((b) => (b.step === step ? asList(b.body.assign) : []))) as Obj;

test("入力のパターンは、run-input.ts のパターンと同じ", () => {
  assert.deepEqual(validateAssigned("patterns"), Object.fromEntries(Object.entries(RUN_INPUT_PATTERNS).map(([name, re]) => [name, re.source])));
  // YAML の式にはフラグを付けられない
  for (const [name, re] of Object.entries(RUN_INPUT_PATTERNS)) assert.equal(re.flags, "", name);
});

test("種類ごとのキーは、run-input.ts の表と同じ。必須のキーは、2 つ以上欠けたときに先に挙げるものが変わらないよう、順も同じ", () => {
  const { allowedKeys, requiredKeys } = validateAssigned("keySets");
  const column = (name: "allowed" | "required") => Object.fromEntries(Object.entries(RUN_INPUT_KEYS).map(([kind, k]) => [kind, [...k[name]]]));
  const sorted = (m: unknown) => Object.fromEntries(Object.entries(asObj(m)).map(([k, v]) => [k, asList(v).map(String).sort()]));
  assert.deepEqual(requiredKeys, column("required"));
  assert.deepEqual(sorted(allowedKeys), sorted(column("allowed")));
});

test("入力を拒む文は、どれも run-input.ts が同じ文で拒む例（run-input-cases.ts）を持つ", () => {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 式の文字列の部分はそのまま、変数の部分は任意の文字列として照らす
  const pattern = (message: string): RegExp => {
    const e = expr(message);
    return new RegExp(`^${e === null ? escape(message) : e.split(/ \+ (?=")|(?<=") \+ /).map((p) => (p.startsWith('"') ? escape(p.slice(1, -1)) : "[^]+")).join("")}$`);
  };
  const messagesOf = (sub: string) => bodies(sub).flatMap(({ body }) => (isObj(body.raise) ? [String(body.raise.message)] : []));
  const checked = callArgs("check_pattern").flatMap((a) => messagesOf("check_pattern").map((m) => m.replace('name + "', `"${String(a.name)}`)));
  const messages = [...messagesOf("validate_input"), ...checked];
  assert.equal(messages.length, 29);
  for (const m of messages) assert.ok(rejected.some(([, got]) => pattern(m).test(got)), m);
});

test("入力の検証を変えたら、run-input.ts の検証も同じに直してから、このハッシュを更新する", () => {
  const hash = createHash("sha256").update(JSON.stringify([workflow.validate_input, workflow.check_pattern])).digest("hex");
  assert.equal(hash, "b1cfb211d8cec5f92ccb21ebb46b3cbe3fb541852e438e820d6e0ce926e6452b");
});

test("runId は、キーの無い daily・ops-・ui- の 3 つの式で組み立てる（3.1 の表）", () => {
  const e = exprsOf("validate_input");
  for (const want of [
    `"daily-" + text.replace_all(text.substring(time.format(sys.now(), "Asia/Tokyo"), 0, 10), "-", "") + "-1"`,
    `"ops-" + default(siteId, "all") + "-" + text.substring(key, 4, len(key))`,
    `"ui-" + siteId + "-" + kind + "-" + text.substring(key, 3, len(key))`,
  ]) {
    assert.ok(e.includes(want), want);
  }
});

const ARGV = [
  `["check-daily", "--exec=" + execId]`,
  `["unlock", "--run=" + req.runId, "--exec=" + execId]`,
  `["unlock", "--run=" + req.runId, "--exec=" + execId, "--assume-not-found-ended"]`,
  `["unlock", "--sites=" + req.sites, "--env=" + req.env, "--exec=" + execId]`,
  `["unlock", "--sites=" + req.sites, "--env=" + req.env, "--exec=" + execId, "--assume-not-found-ended"]`,
  `["prepare", req.kind, req.runId, default(req.siteId, "_"), req.env, execId, req.triggeredBy, default(req.releaseId, "_"), default(req.beforeRunId, "_"), acceptShrink]`,
  `["ingest", req.runId, execId]`,
  `["cleanup", "--run=" + req.runId, "--exec=" + execId, "--steps=dedupe"]`,
  `["finalize", req.runId, execId]`,
  `["capture", runId, execId, generation]`,
  `["cleanup", "--run=" + runId, "--sites=" + siteId, "--exec=" + execId, "--steps=dedupe"]`,
  `["cleanup", "--run=" + runId, "--sites=" + siteId, "--exec=" + execId, "--steps=cancel"]`,
];

test("Job に渡す args は、計画 2.1 の各手順の args の並びだけ（prepare はいつも 10 個、無い値は _）", () => {
  const got = new Set([...callArgs("launch"), ...callArgs("run_ops")].map((a) => expr(String(a.argv))).filter((e) => e !== "argv"));
  assert.deepEqual([...got].sort(), [...ARGV].sort());
});

test("validate_input は、ほかの subworkflow が req から読む全てのキーを返す", () => {
  const returned = bodies("validate_input").find(({ step }) => step === "normalized");
  const keys = Object.keys(asObj(returned?.body.return));
  for (const sub of subworkflows) {
    for (const e of exprsOf(sub)) for (const [, k] of withoutStrings(e).matchAll(/\breq\.(\w+)/g)) assert.ok(keys.includes(k!), `${sub}: req.${k}`);
  }
});

test("入力の検証は、kind ごとの env、キーの接頭辞と triggeredBy の組、all の予約、unlock の排他、acceptShrink の条件を確かめる", () => {
  const conditions = bodies("validate_input").flatMap(({ body }) => asList(body.switch).map((c) => String(asObj(c).condition)));
  for (const want of [
    '${kind == "daily" and envName != "prod"}',
    '${(kind == "release-before" or kind == "release-after") and envName != "stg"}',
    '${kind != "daily" and text.match_regex(key, uiKeyPattern)}',
    '${text.match_regex(key, opsKeyPattern) and text.match_regex(triggeredBy, opsTriggeredPattern)}',
    '${text.match_regex(key, uiKeyPattern) and text.match_regex(triggeredBy, uiTriggeredPattern)}',
    '${not(text.match_regex(siteId, sitePattern)) or siteId == "all"}',
    '${not(text.match_regex(s, sitePattern)) or s == "all"}',
    '${map.get(input, "runId") != null and siteIds == null and envName == null}',
    '${map.get(input, "runId") == null and siteIds != null and envName != null}',
    '${map.get(input, "acceptShrink") == true and siteId == null}',
  ]) {
    assert.ok(conditions.includes(want), want);
  }
});

test("run_ops は、待ちが例外になったら vg-ops の実行を止めてから元の例外を投げ直す", () => {
  const waitTry = tryOf("run_ops", "wait");
  assert.ok(waitTry);
  const handler = asList(asObj(waitTry.body.except).steps).map((s) => Object.entries(asObj(s))[0]!);
  assert.deepEqual(handler.map(([, b]) => tryCalls(asObj(b))[0] === "stop" || asObj(b).raise), [true, "${e}"]);
});

test("acceptShrink は true か false の文字列で渡す", () => {
  assert.ok(exprsOf("run_capture").includes(`if(req.acceptShrink, "true", "false")`));
});

test("Job の起動は args と taskCount だけを上書きし、環境変数は上書きしない", () => {
  const runs = callArgs("googleapis.run.v2.projects.locations.jobs.run");
  assert.equal(runs.length, 1);
  const overrides = asObj(asObj(runs[0]!.body).overrides);
  assert.deepEqual(Object.keys(overrides).sort(), ["containerOverrides", "taskCount"]);
  assert.deepEqual(asList(overrides.containerOverrides).map((c) => Object.keys(asObj(c))), [["args"]]);
  assert.equal(asObj(runs[0]!.connector_params).skip_polling, true);
});

test("ポーリングは、撮影 4 時間・取り込み 2 時間・vg-ops 3 時間 10 分・取り消しの確認 10 分で切れる", () => {
  const got = calls("wait").map(({ sub, body }) => `${sub}:${asObj(body.args).intervalSeconds}x${asObj(body.args).maxPolls}`).sort();
  assert.deepEqual(got, ["capture_site:30x480", "run_capture:30x240", "run_ops:10x1140", "stop:10x60"]);
});

test("executions.get は 500 を含めてやり直す", () => {
  const poll = tryOf("wait", "googleapis.run.v2.projects.locations.jobs.executions.get");
  assert.ok(poll);
  const retry = asObj(poll.body.retry);
  assert.equal(retry.predicate, "${is_retryable_get}");
  assert.equal(retry.max_retries, 5);
  assert.ok(exprsOf("is_retryable_get").some((e) => e.includes("in [429, 500, 502, 503, 504]")));
});

test("Execution の終わりは、completionTime か Completed の終わりの状態で、取り消しの途中（CANCELLING）でないこととする", () => {
  const e = exprsOf("is_done").join("\n");
  for (const want of ['map.get(execution, "completionTime") != null', '"CONDITION_SUCCEEDED", "CONDITION_FAILED"', 'map.get(c, "executionReason") == "CANCELLING"', "completed and not(cancelling)"]) {
    assert.ok(e.includes(want), want);
  }
  assert.ok(callArgs("is_done").length >= 1 && calls("is_done").every(({ sub }) => sub === "wait"), "終わりの判定は wait だけが is_done で行う");
});

test("例外の code は、同じ switch の前の条件で型を確かめてから比べる（整数と文字列の比較は例外になる）", () => {
  const uses = (text: string): string[] =>
    [...text.replace(/get_type\(map\.get\(\w+, "code"\)\)/g, "").matchAll(/map\.get\((\w+), "code"\)/g)].map((m) => m[1]!);
  for (const sub of subworkflows) {
    for (const { body } of bodies(sub)) {
      if ("condition" in body) continue;
      const checked = new Set<string>();
      for (const c of asList(body.switch).map(asObj)) {
        const cond = String(c.condition);
        if (/map\.get\(\w+, "code"\)/.test(cond)) for (const v of uses(cond)) assert.ok(checked.has(v), `${sub}: ${cond}`);
        for (const [, v] of cond.matchAll(/get_type\(map\.get\((\w+), "code"\)\)/g)) checked.add(v!);
      }
      const rest = JSON.stringify({ ...body, switch: undefined, steps: undefined, try: undefined, except: undefined, for: undefined, parallel: undefined });
      assert.ok(!/map\.get\(\w+, \\"code\\"\)/.test(rest), `${sub}: switch の外で code を読む ${rest}`);
    }
  }
});

test("Firestore の読み取りは、いつも mask.fieldPaths で絞る", () => {
  const gets = callArgs("googleapis.firestore.v1.projects.databases.documents.get");
  assert.ok(gets.length >= 1);
  for (const a of gets) assert.ok(asObj(a.mask).fieldPaths !== undefined, JSON.stringify(a));
  const viaHelper = callArgs("get_doc");
  assert.ok(viaHelper.length >= 1);
  for (const a of viaHelper) assert.ok(Array.isArray(a.fields) && a.fields.length > 0, JSON.stringify(a));
});

const WRITES = ["ingestShards", "ingestExecution", "jobExecution", '${"jobExecutions.`" + siteId + "`"}'];

test("Firestore に書くのは、ロックの jobExecution と run の jobExecutions・ingestShards・ingestExecution（計画 4.1 の vg-launcher の範囲）だけで、どの書き込みも updateMask と exists を付ける", () => {
  const writes = [
    ...callArgs("googleapis.firestore.v1.projects.databases.documents.patch"),
    ...callArgs("googleapis.firestore.v1.projects.databases.documents.commit").flatMap((a) => asList(asObj(a.body).writes).map(asObj)),
  ];
  const fields = new Set<string>();
  for (const w of writes) {
    assert.equal(asObj(w.currentDocument).exists, true, JSON.stringify(w));
    const paths = asObj(w.updateMask).fieldPaths;
    assert.ok(Array.isArray(paths), JSON.stringify(w));
    for (const p of paths) fields.add(String(p));
  }
  assert.deepEqual([...fields].sort(), [...WRITES].sort());
});

test("枝の except は、408・429 以外の 4xx の起動の失敗（launch_rejected）だけを記録して進み、それ以外の cleanup の失敗は外に出す", () => {
  const launchTry = tryOf("capture_site", "launch");
  assert.ok(launchTry, "launch だけを囲む try がある");
  assert.deepEqual(tryCalls(launchTry.body), ["launch"]);
  const inner = strings(launchTry.body.except).join("\n");
  for (const want of ["launch_rejected", "408", "429"]) assert.ok(inner.includes(want), want);
  const branch = bodies("capture_site").find(({ body }) => asList(asObj(body.try).steps).some((s) => Object.keys(asObj(s)).includes(launchTry.step!)));
  assert.ok(branch, "起動・記録・待ちを囲む枝の try がある");
  const handler = JSON.stringify(branch.body.except);
  assert.ok(handler.includes('\\"launch_rejected\\"'), "枝の except が launch_rejected で分ける");
  assert.ok(handler.includes('"event":"cleanup_failed"'), "記録して進む側がある");
  assert.ok(/"raise":"\$\{\w+\}"/.test(handler), "cleanup の失敗を外に出す raise がある");
});

test("撮るシャードが 0 件なら capture・ingest・dedupe を飛ばして finalize に進む", () => {
  const conditions = bodies("run_capture").flatMap(({ body }) => asList(body.switch).map(asObj));
  assert.ok(conditions.some((c) => c.condition === "${len(captureShards) == 0}" && c.next === "noShards"));
  const steps = asList(asObj(workflow.run_capture).steps).map((s) => Object.entries(asObj(s))[0]!);
  const at = steps.findIndex(([name]) => name === "noShards");
  assert.ok(at >= 0, "noShards がある");
  const noShards = asObj(steps[at]![1]);
  const after = typeof noShards.next === "string" ? steps.find(([name]) => name === noShards.next) : steps[at + 1];
  assert.ok(JSON.stringify(noShards).includes("ingestShards"), "空の ingestShards を書く");
  assert.ok(!JSON.stringify(noShards).includes("launch"), "capture・ingest を起動しない");
  assert.ok(JSON.stringify(noShards).includes(`\\"finalize\\"`) || JSON.stringify(after).includes(`\\"finalize\\"`), "finalize へ進む");
});

test("撮影の種類の例外は外側の except が unlock を呼んでから状態を返し、ERROR のログを出す。入力の検証の例外と unlock の失敗は実行の失敗になる", () => {
  const top = asList(asObj(workflow.main).steps).map((st) => Object.keys(asObj(st))[0]);
  assert.ok(top.includes("checkInput") && top.indexOf("checkInput") < top.indexOf("capture"), "入力の検証は外側の try の外");
  const unlockAfterError = bodies("main").find(({ step }) => step === "unlockAfterError");
  assert.ok(unlockAfterError && unlockAfterError.body.call === "run_ops" && !("try" in unlockAfterError.body), "unlock の失敗は外に出す");
  const capture = tryOf("main", "run_capture");
  assert.ok(capture, "run_capture を try で囲む");
  const handler = JSON.stringify(capture.body.except);
  assert.ok(handler.includes('\\"unlock\\", \\"--run=\\" + req.runId'), "unlock を呼ぶ");
  assert.ok(handler.includes('"severity":"ERROR"'), "ERROR のログ");
  const errorDone = bodies("main").find(({ step }) => step === "errorDone");
  assert.equal(asObj(errorDone?.body.return).outcome, "error", "outcome: error を返す");
  const stateRead = bodies("main").find(({ step }) => step === "stateAfterError");
  assert.ok(stateRead && "except" in stateRead.body, "状態を読めなくても実行を失敗にしない");
});

const conditionsOf = (sub: string, step: string): Obj[] =>
  asList(bodies(sub).find((b) => b.step === step)?.body.switch).map(asObj);

test("撮影ジョブの名前は、prepare が run に書いた枠で決め、枠が無ければ起動せずに枝の失敗にする", () => {
  const jobNames = bodies("capture_site").flatMap(({ body }) => asList(body.assign).flatMap((a) => strings(asObj(a).job)));
  assert.deepEqual(jobNames, ['${jobs + "vg-cap-" + slot}']);
  assert.ok(!source.includes('"vg-cap-" + siteId'));
  const args = asObj(bodies("run_capture").find(({ step }) => step === "captureSite")?.body.args);
  assert.equal(args.slot, '${map.get(run, ["fields", "slots", "mapValue", "fields", siteId, "stringValue"])}');
  assert.ok(asList(asObj(bodies("run_capture").find(({ step }) => step === "readRun")?.body.args).fields).includes("slots"), "run の slots を読む");
  assert.ok(conditionsOf("capture_site", "hasInputs").some((c) => c.condition === "${slot == null}" && asObj(c.raise).code === "no_slot"));
  const steps = asList(asObj(bodies("capture_site").find(({ step }) => step === "attempt")?.body.try).steps).map((s) => Object.keys(asObj(s))[0]);
  assert.deepEqual(steps.slice(0, 3), ["hasInputs", "jobOf", "launchCapture"], "確かめてから名前を作って起動する");
});

test("起動を拒まれたとみなすのは 408・429 を除く 4xx だけで、枝の except はそれ以外の cleanup の失敗を外に出す", () => {
  assert.deepEqual(
    conditionsOf("capture_site", "launchStatus").map((c) => [c.condition, c.raise]),
    [
      ['${get_type(map.get(e, "code")) != "integer"}', "${e}"],
      ['${map.get(e, "code") >= 400 and map.get(e, "code") < 500 and not(map.get(e, "code") in [408, 429])}', { code: "launch_rejected", message: '${"撮影ジョブの起動を拒まれました: " + job}', cause: "${e}" }],
    ],
  );
  assert.deepEqual(
    conditionsOf("capture_site", "launched").map((c) => [c.condition, c.raise]),
    [
      ['${get_type(map.get(e, "code")) != "string"}', "${ce}"],
      ['${map.get(e, "code") != "launch_rejected"}', "${ce}"],
    ],
  );
});

// 手元の実行役は、owner と同じ条件を store.ts の recordJobExecution に持つ。式を変えたら、そちらも同じ条件に直す
test("実行名は、ロックの runId・workflowExecution が自分のもので run が active のときだけ書き、409・429・500 系と接続のエラーで 5 回までやり直し、失敗したトランザクションは rollback してから例外を戻す", () => {
  assert.deepEqual(conditionsOf("record_execution", "owner").map((c) => [c.condition, c.next]), [
    ['${map.get(lock, ["fields", "runId", "stringValue"]) == runId and map.get(lock, ["fields", "workflowExecution", "stringValue"]) == execId and map.get(run, ["fields", "state", "stringValue"]) == "active"}', "commit"],
  ]);
  const transaction = bodies("record_execution").find(({ step }) => step === "transaction");
  assert.equal(asObj(transaction?.body.retry).predicate, "${is_retryable_transaction}");
  assert.ok(exprsOf("is_retryable_transaction").includes('map.get(e, "code") in [409, 429, 500, 502, 503, 504]'));
  assert.ok(!exprsOf("is_retryable_transaction").some((e) => e.includes("lock_lost")), "lock_lost はやり直さない");
  assert.equal(asObj(transaction?.body.retry).max_retries, 5);
  assert.deepEqual(asObj(transaction?.body.retry).backoff, { initial_delay: 1, max_delay: 16, multiplier: 2 });
  const attempt = bodies("record_execution").find(({ step }) => step === "attempt");
  assert.deepEqual(asList(asObj(attempt?.body.try).steps).map((st) => Object.keys(asObj(st))[0]).slice(0, 2), ["resetTransaction", "begin"], "やり直しのたびに前の回のトランザクションを忘れてから begin する");
  assert.deepEqual(conditionsOf("record_execution", "abandoned").map((c) => [c.condition, c.raise]), [
    ['${tx == null or get_type(map.get(te, "code")) == "string"}', "${te}"],
  ]);
  assert.equal(bodies("record_execution").find(({ step }) => step === "rethrowTransaction")?.body.raise, "${te}");
  const handler = asList(asObj(attempt?.body.except).steps).map((st) => Object.entries(asObj(st))[0]!);
  assert.deepEqual(handler.map(([name]) => name), ["abandoned", "rollbackAfterError", "rethrowTransaction"]);
  assert.deepEqual(tryCalls(asObj(handler[1]![1])), ["googleapis.firestore.v1.projects.databases.documents.rollback"]);
  assert.ok(exprsOf("is_connection_error").includes('"ConnectionError" in tags or "ConnectionFailedError" in tags or "TimeoutError" in tags'));
  assert.deepEqual(calls("is_connection_error").map(({ sub }) => sub).sort(), ["is_retryable_get", "is_retryable_transaction"]);
});

// 手元の実行役は、outcomeCheck・runCheck と同じ条件を local-run.ts の prepareAndCapture に、ownLock と同じ条件を store.ts の ownedShards に持つ。式を変えたら、そちらも同じ条件に直す
test("既にある run は撮らずに返し、撮るシャード・取り込む一覧・取り込みの task の数は自分のロックのシャードだけから作る", () => {
  const branches = (step: string) => conditionsOf("run_capture", step).map((c) => [c.condition, isObj(c.raise) ? c.raise.code : asObj(c.return).outcome]);
  assert.deepEqual(branches("outcomeCheck"), [
    ["${outcome == null}", "no_prepare_outcome"],
    ['${map.get(outcome, ["fields", "outcome", "stringValue"]) == "rejected"}', "rejected"],
  ]);
  assert.deepEqual(branches("runCheck"), [
    ["${run == null}", "no_run"],
    ['${map.get(run, ["fields", "workflowExecution", "stringValue"]) != execId}', "existing"],
    ['${map.get(run, ["fields", "state", "stringValue"]) != "active"}', "created"],
  ]);
  assert.deepEqual(conditionsOf("run_capture", "ownLock").map((c) => c.condition), [
    '${map.get(lock, ["fields", "runId", "stringValue"]) == req.runId and map.get(lock, ["fields", "workflowExecution", "stringValue"]) == execId}',
  ]);
  const assigned = bodies("run_capture").flatMap(({ step, body }) => asList(body.assign).flatMap((a) => Object.keys(asObj(a)).filter((k) => k === "captureShards" || k === "shardValues").map((k) => `${step}:${k}`)));
  assert.deepEqual(assigned.sort(), ["addShard:captureShards", "addShard:shardValues", "init:captureShards", "init:shardValues"]);
  assert.ok(asList(conditionsOf("run_capture", "ownLock")[0]?.steps).some((st) => "addShard" in asObj(st)), "足すのは自分のロックの条件の中だけ");
  const capture = bodies("run_capture").find(({ step }) => step === "capture");
  assert.equal(asObj(asObj(capture?.body.parallel).for).in, "${captureShards}", "撮るのは選んだシャードだけ");
  assert.ok(JSON.stringify(bodies("run_capture").find(({ step }) => step === "writeIngestShards")?.body).includes('"values":"${shardValues}"'), "取り込むのも選んだシャードだけ");
  assert.equal(callArgs("launch").find((a) => String(a.job).includes("vg-ingest"))?.taskCount, "${len(captureShards)}", "取り込みの task は選んだシャードの数");
});

test("Firestore の patch は、どれも 429・500 系と接続のエラーでやり直す", () => {
  const patches = all.filter(({ body }) => tryCalls(body).includes("googleapis.firestore.v1.projects.databases.documents.patch"));
  assert.equal(patches.length, calls("googleapis.firestore.v1.projects.databases.documents.patch").length);
  for (const { step, body } of patches) assert.equal(asObj(body.retry).predicate, "${is_retryable_get}", String(step));
});

test("ingestShards を書けなければ、取り込む一覧の無い run を finalize に渡さず外側の except に回す", () => {
  const write = bodies("run_capture").find(({ step }) => step === "writeIngestShards");
  assert.ok(write && !("except" in write.body));
});

test("取り込みの実行名の記録は、1 回 10 秒・6 回・待ちの合計 30 秒までで、取り込みの task が待つ 2 分に収まる", () => {
  const record = bodies("run_capture").find(({ step }) => step === "recordIngest");
  const retry = asObj(record?.body.retry);
  assert.equal(retry.max_retries, 5);
  assert.deepEqual(retry.backoff, { initial_delay: 2, max_delay: 8, multiplier: 2 });
  assert.equal(asObj(asObj(asObj(record?.body.try).args).connector_params).timeout, 10);
});

test("やり直しの判定は、接続のエラーなら code を見ずにやり直す", () => {
  for (const sub of ["is_retryable_get", "is_retryable_transaction"]) {
    assert.deepEqual(conditionsOf(sub, "check")[0], { condition: "${connection}", return: true }, sub);
  }
});

test("取り込みの except は、実行名があるときだけ止めてから finalize に進み、通常の経路は 0 件の書き込みを飛ばす", () => {
  const running = conditionsOf("run_capture", "ingestRunning");
  assert.deepEqual(running.map((c) => c.condition), ["${ingestExecution != null}"]);
  assert.ok(JSON.stringify(running[0]?.steps).includes('"call":"stop"'));
  assert.equal(bodies("run_capture").find(({ step }) => step === "dedupe")?.body.next, "finalize");
  const ingest = tryOf("run_capture", "launch");
  assert.ok(!JSON.stringify(ingest?.body.except).includes('"raise"'), "取り込みの失敗を外に出さない");
});

test("unlock は、runId と assumeNotFoundEnded の組ごとに決まった args で起動する", () => {
  const firstStep = (c: Obj): Obj => asObj(Object.values(asObj(asList(c.steps)[0]))[0]);
  const got = conditionsOf("main", "unlock").map((c) => [c.condition, asObj(firstStep(c).args).argv]);
  assert.deepEqual(got, [
    ["${req.runId != null and req.assumeNotFoundEnded}", '${["unlock", "--run=" + req.runId, "--exec=" + execId, "--assume-not-found-ended"]}'],
    ["${req.runId != null}", '${["unlock", "--run=" + req.runId, "--exec=" + execId]}'],
    ["${req.assumeNotFoundEnded}", '${["unlock", "--sites=" + req.sites, "--env=" + req.env, "--exec=" + execId, "--assume-not-found-ended"]}'],
    ["${true}", '${["unlock", "--sites=" + req.sites, "--env=" + req.env, "--exec=" + execId]}'],
  ]);
});

test("Terraform は vg-daily を daily_paused、vg-check-daily を check_daily_paused で動かし、どちらも既定は止めて null を受け付けない", () => {
  const main = readFileSync(join(import.meta.dirname, "../../infra/main.tf"), "utf8");
  assert.match(main, /^\s*paused\s*=\s*each\.key == "vg-daily" \? var\.daily_paused : var\.check_daily_paused$/m);
  const variables = readFileSync(join(import.meta.dirname, "../../infra/variables.tf"), "utf8");
  for (const name of ["daily_paused", "check_daily_paused"]) {
    const block = variables.slice(variables.indexOf(`variable "${name}"`));
    assert.match(block.slice(0, block.indexOf("\n}")), /nullable\s*=\s*false[\s\S]*default\s*=\s*true/, name);
  }
});

test("撮影ジョブ・取り込みの実行名は、jobs.run の応答の Execution 名（metadata.name）の最後の要素にする", () => {
  assert.ok(exprsOf("launch").includes('text.split(operation.metadata.name, "/")'));
  assert.equal(bodies("launch").find(({ step }) => step === "done")?.body.return, "${parts[len(parts) - 1]}");
});

test("vg-ops が成功で終わらなければ ops_failed として例外にする", () => {
  assert.deepEqual(conditionsOf("run_ops", "result").map((c) => [c.condition, asObj(c.raise).code]), [["${not(ok)}", "ops_failed"]]);
});

test("ERROR のログに出すのは、workflow_error と、後始末・取り消しの失敗（cleanup_failed・ingest_cancel_failed・stop_failed）だけ", () => {
  const errors = calls("sys.log").map(({ body }) => asObj(body.args)).filter((a) => a.severity === "ERROR");
  assert.deepEqual([...new Set(errors.map((a) => asObj(a.json).event))].sort(), ["cleanup_failed", "ingest_cancel_failed", "stop_failed", "workflow_error"]);
});

test("Workflows が予約している env を変数名に使わない", () => {
  // 予約語は公式に一覧が無いので、デプロイの構文検査で拒まれた名前をここで止める
  assert.doesNotMatch(source, /^\s+(- env:|(as|result|value): env\s*$)/m);
});
