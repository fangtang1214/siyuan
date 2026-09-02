import { z } from "zod";
import { apiError, ok, readJson, requestIp } from "@/lib/api";
import { requireSuperAdmin, requireUser, validateCsrf } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { insertProofRows } from "@/lib/sample-cost-db";
import { readPayloadAndProofs, removeSavedProofs, saveProofFiles, voidRecordSchema } from "@/lib/sample-costs";

const money = z.coerce.number().min(0).max(99_999_999);
const updateSchema = z.object({
  returnedAt: z.string().date("请选择退样日期"),
  returnShipping: money,
  expectedRefund: money,
  noRefund: z.boolean(),
  refundFailed: z.boolean().default(false),
  note: z.string().trim().max(500).optional().nullable(),
}).superRefine((value, context) => {
  if (value.noRefund && value.expectedRefund !== 0) context.addIssue({ code: "custom", path: ["expectedRefund"], message: "无需退款时预计退款金额必须为 0" });
  if (!value.noRefund && value.expectedRefund <= 0) context.addIssue({ code: "custom", path: ["expectedRefund"], message: "请填写预计退款金额，或选择无需退款" });
  if (value.noRefund && value.refundFailed) context.addIssue({ code: "custom", path: ["refundFailed"], message: "无需退款不能同时标记退款失败" });
});

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  let savedProofs: Awaited<ReturnType<typeof saveProofFiles>> = [];
  try {
    await validateCsrf(request);
    const user = await requireUser("products:edit");
    const { id } = await context.params;
    const submitted = await readPayloadAndProofs<unknown>(request);
    const input = updateSchema.parse(submitted.payload);
    const sql = getDb();
    const [before] = await sql`SELECT * FROM sample_return_records WHERE id = ${id} AND voided_at IS NULL`;
    if (!before) return Response.json({ ok: false, message: "退样记录不存在或已作废" }, { status: 404 });
    if (input.noRefund) {
      const [refunds] = await sql`SELECT count(*)::int AS count FROM sample_refund_records WHERE return_id = ${id} AND voided_at IS NULL`;
      if (Number(refunds.count) > 0) return Response.json({ ok: false, message: "该退样已有到账记录，不能改为无需退款" }, { status: 409 });
    }
    const [proofs] = await sql`SELECT count(*)::int AS count FROM sample_cost_proofs WHERE return_id = ${id}`;
    if (input.returnShipping > 0) {
      if (Number(proofs.count) === 0 && submitted.files.length === 0) return Response.json({ ok: false, message: "填写退货运费时请上传至少一张凭证" }, { status: 409 });
    }
    if (Number(proofs.count) + submitted.files.length > 5) return Response.json({ ok: false, message: "每笔记录最多保留 5 张凭证" }, { status: 400 });
    savedProofs = await saveProofFiles(submitted.files);
    const updated = await sql.begin(async (tx) => {
      const [record] = await tx`
        UPDATE sample_return_records SET
          returned_at = ${input.returnedAt}, return_shipping = ${input.returnShipping},
          expected_refund = ${input.noRefund ? 0 : input.expectedRefund}, no_refund = ${input.noRefund},
          refund_failed = ${input.noRefund ? false : input.refundFailed}, note = ${input.note || null}, updated_at = now()
        WHERE id = ${id} AND voided_at IS NULL RETURNING id
      `;
      await insertProofRows(tx, savedProofs, { returnId: id }, user.id);
      return record;
    });
    savedProofs = [];
    await writeAudit(user, "sample_return.update", "sample_return", id, "修改退样记录", { before, after: input }, requestIp(request));
    return ok(updated);
  } catch (error) {
    await removeSavedProofs(savedProofs);
    return apiError(error);
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await validateCsrf(request);
    const user = await requireSuperAdmin();
    const { id } = await context.params;
    const input = voidRecordSchema.parse(await readJson(request));
    const sql = getDb();
    const [record] = await sql`SELECT id FROM sample_return_records WHERE id = ${id} AND voided_at IS NULL`;
    if (!record) return Response.json({ ok: false, message: "退样记录不存在或已作废" }, { status: 404 });
    const [activeRefunds] = await sql`SELECT count(*)::int AS count FROM sample_refund_records WHERE return_id = ${id} AND voided_at IS NULL`;
    if (Number(activeRefunds.count) > 0) {
      return Response.json({ ok: false, message: "该退样记录已有退款流水，请先作废相关退款" }, { status: 409 });
    }
    await sql.begin(async (tx) => {
      const items = await tx`
        SELECT i.sample_id, m.id AS movement_id, m.from_status, m.from_department_id, m.from_location_id,
               (SELECT latest.id FROM sample_movements latest WHERE latest.sample_id = i.sample_id ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1) AS latest_movement_id,
               s.status
        FROM sample_return_items i
        JOIN samples s ON s.id = i.sample_id
        LEFT JOIN sample_movements m ON m.sample_return_id = i.return_id AND m.sample_id = i.sample_id
        WHERE i.return_id = ${id} AND i.voided_at IS NULL
      `;
      await tx`UPDATE sample_return_records SET voided_at = now(), voided_by = ${user.id}, void_reason = ${input.reason}, updated_at = now() WHERE id = ${id}`;
      await tx`UPDATE sample_return_items SET voided_at = now() WHERE return_id = ${id} AND voided_at IS NULL`;
      for (const item of items) {
        if (!item.movementId || item.latestMovementId !== item.movementId || item.status !== "returned") continue;
        await tx`
          UPDATE samples SET status = ${item.fromStatus}, current_department_id = ${item.fromDepartmentId},
            current_location_id = ${item.fromLocationId}, updated_at = now()
          WHERE id = ${item.sampleId}
        `;
        await tx`
          INSERT INTO sample_movements (
            sample_id, from_status, to_status, to_department_id, to_location_id,
            operator_id, remark
          ) VALUES (
            ${item.sampleId}, 'returned', ${item.fromStatus}, ${item.fromDepartmentId},
            ${item.fromLocationId}, ${user.id}, ${`退样记录作废：${input.reason}`}
          )
        `;
      }
    });
    await writeAudit(user, "sample_return.void", "sample_return", id, `作废退样记录：${input.reason}`, undefined, requestIp(request));
    return ok({ voided: true });
  } catch (error) {
    return apiError(error);
  }
}
