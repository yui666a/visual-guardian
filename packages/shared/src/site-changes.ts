import { FieldValue, type Firestore } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import type { AuditLine, AuditLog, Decider, UnreadableReason } from "./approvals.ts";
import { idSchema } from "./config.ts";
import { dateOf, timestampSchema } from "./models.ts";

const actionSchema = z.enum(["add", "edit", "state", "remove", "basic_auth"]);
export type SiteChangeAction = z.output<typeof actionSchema>;
/** unknown は、設定の切り替えの前に書いた形。途中で落ちると、切り替わったか分からないまま残る */
const outcomeSchema = z.enum(["unknown", "applied", "not_applied"]);
export type SiteChangeOutcome = z.output<typeof outcomeSchema>;

/** `siteChanges/{key}`。before と after は、利用者が書いた形の設定（sources の 1 件）の JSON */
const siteChangeDocSchema = z.object({
  auditId: z.string(),
  auditPending: z.boolean(),
  siteId: idSchema,
  action: actionSchema,
  by: z.object({ sub: z.string(), email: z.string() }),
  at: timestampSchema,
  before: z.string().optional(),
  after: z.string().optional(),
  generation: z.string().optional(),
  outcome: outcomeSchema,
});

/** 変える中身。やり直しで枠と自動の id が変わりうるので、記録を作った後も書き換える */
export type SiteChangeContent = Readonly<{ siteId: string; before?: unknown; after?: unknown }>;

export type SiteChanges = Readonly<{
  /** その操作が既に受け付けられていれば、その記録 */
  find(key: string): Promise<Readonly<{ siteId: string; outcome: SiteChangeOutcome }> | undefined>;
  /** 設定を切り替える前に呼ぶ。書けなければ例外にし、呼び出し側は設定を変えない */
  begin(key: string, action: SiteChangeAction, by: Decider, content: SiteChangeContent): Promise<"created" | "exists">;
  revise(key: string, content: SiteChangeContent): Promise<void>;
  /** 結果を書いて監査ログの 1 行を出す。設定は変わった後なので、失敗しても例外にしない（印が残り、check-daily が出し直す） */
  finish(key: string, outcome: Exclude<SiteChangeOutcome, "unknown">, generation?: string): Promise<void>;
}>;

const contentFields = (c: SiteChangeContent) => ({
  siteId: c.siteId,
  ...(c.before === undefined ? {} : { before: JSON.stringify(c.before) }),
  ...(c.after === undefined ? {} : { after: JSON.stringify(c.after) }),
});

const ALREADY_EXISTS = 6;

export function firestoreSiteChanges(deps: Readonly<{ db: Firestore; log: AuditLog; newAuditId: () => string }>): SiteChanges {
  const ref = (key: string) => deps.db.collection("siteChanges").doc(key);
  return {
    async find(key) {
      const snap = await ref(key).get();
      return snap.exists ? siteChangeDocSchema.pick({ siteId: true, outcome: true }).parse(snap.data()) : undefined;
    },
    async begin(key, action, by, content) {
      if (by.sub === "" || by.email === "") throw new Error("変えた人（sub とメール）がありません");
      try {
        await ref(key).create({
          auditId: deps.newAuditId(), auditPending: true, action, by: { sub: by.sub, email: by.email }, at: FieldValue.serverTimestamp(), outcome: "unknown", ...contentFields(content),
        });
        return "created";
      } catch (e) {
        if (z.object({ code: z.literal(ALREADY_EXISTS) }).safeParse(e).success) return "exists";
        throw e;
      }
    },
    async revise(key, content) {
      await ref(key).update(contentFields(content));
    },
    async finish(key, outcome, generation) {
      try {
        await ref(key).update({ outcome, ...(generation === undefined ? {} : { generation }) });
        const line = siteChangeAuditLine(key, (await ref(key).get()).data(), false);
        if (Result.isFailure(line)) throw new Error(line.error);
        deps.log(line.value.event, line.value.fields);
        await ref(key).update({ auditPending: false });
      } catch (e) {
        deps.log("audit_emit_failed", { severity: "WARNING", siteChangeId: key, error: e instanceof Error ? e.message : String(e) });
      }
    },
  };
}

/** Cloud Logging の 1 行の上限は 256 KB。JSON の文字列に入れるので、引用符の分で 2 倍近くになりうる */
const AUDIT_CONTENT_MAX_BYTES = 110_000;

// 出す欄を列挙するのは、文書に欄が足されたときに、レビューを経ずに消せないログへ流れないようにするため（approvals.ts と同じ）
export function siteChangeAuditLine(docId: string, data: unknown, reemitted: boolean): Result.Result<AuditLine, UnreadableReason> {
  const parsed = siteChangeDocSchema.safeParse(data);
  if (!parsed.success) return Result.fail("schema_mismatch");
  const c = parsed.data;
  // 画面からは超えないが、YAML から移した大きい設定では超えうる。上限を超えた行は、監査ログに届かない
  const tooLarge = Buffer.byteLength(`${c.before ?? ""}${c.after ?? ""}`) > AUDIT_CONTENT_MAX_BYTES;
  return Result.succeed({
    event: "site_config_changed",
    fields: {
      severity: "NOTICE",
      auditId: c.auditId,
      siteChangeId: docId,
      siteId: c.siteId,
      action: c.action,
      outcome: c.outcome,
      by: { sub: c.by.sub, email: c.by.email },
      at: dateOf(c.at).toISOString(),
      ...(tooLarge ? { contentOmitted: true } : { ...(c.before === undefined ? {} : { before: c.before }), ...(c.after === undefined ? {} : { after: c.after }) }),
      ...(c.generation === undefined ? {} : { generation: c.generation }),
      ...(reemitted ? { reemitted: true } : {}),
    },
  });
}
