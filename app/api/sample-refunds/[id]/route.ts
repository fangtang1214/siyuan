import { apiError, ok, readJson, requestIp } from "@/lib/api";
import { requireSuperAdmin, requireUser, validateCsrf } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { refundRecordSchema, voidRecordSchema } from "@/lib/sample-costs";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await validateCsrf(request);
    const user = await requireUser("products:edit");
    const { id } = await context.params;
    const input = refundRecordSchema.parse(await readJson(request));
    const sql = getDb();
    const [before] = await sql`SELECT * FROM sample_refund_records WHERE id = ${id} AND voided_at IS NULL`;
    if (!before) return Response.json({ ok: false, message: "退款记录不存在或已作废" }, { status: 404 });
    const [updated] = await sql`
      UPDATE sample_refund_records SET
        received_at = ${input.receivedAt}, refund_amount = ${input.refundAmount},
        shipping_compensation = ${input.shippingCompensation}, note = ${input.note || null}, updated_at = now()
      WHERE id = ${id} AND voided_at IS NULL RETURNING id
    `;
    await writeAudit(user, "sample_refund.update", "sample_refund", id, "修改退款到账记录", { before, after: input }, requestIp(request));
    return ok(updated);
  } catch (error) {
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
    const [record] = await sql`SELECT id FROM sample_refund_records WHERE id = ${id} AND voided_at IS NULL`;
    if (!record) return Response.json({ ok: false, message: "退款记录不存在或已作废" }, { status: 404 });
    await sql`UPDATE sample_refund_records SET voided_at = now(), voided_by = ${user.id}, void_reason = ${input.reason}, updated_at = now() WHERE id = ${id}`;
    await writeAudit(user, "sample_refund.void", "sample_refund", id, `作废退款记录：${input.reason}`, undefined, requestIp(request));
    return ok({ voided: true });
  } catch (error) {
    return apiError(error);
  }
}
