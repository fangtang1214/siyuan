import { apiError, ok, readJson, requestIp } from "@/lib/api";
import { requireSuperAdmin, requireUser, validateCsrf } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { sampleCostBatchUpdateSchema, voidRecordSchema } from "@/lib/sample-costs";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await validateCsrf(request);
    const user = await requireUser("products:edit");
    const { id } = await context.params;
    const input = sampleCostBatchUpdateSchema.parse(await readJson(request));
    const sql = getDb();
    const [before] = await sql`SELECT * FROM sample_cost_batches WHERE id = ${id} AND voided_at IS NULL`;
    if (!before) return Response.json({ ok: false, message: "采样记录不存在或已作废" }, { status: 404 });
    if (Number(before.sampleAmount) + input.purchaseShipping <= 0) {
      return Response.json({ ok: false, message: "该批次至少要保留样品金额或采购运费中的一项支出" }, { status: 400 });
    }
    const [updated] = await sql`
      UPDATE sample_cost_batches SET
        sampled_at = ${input.sampledAt}, channel = ${input.channel},
        custom_channel = ${input.customChannel || null}, order_no = ${input.orderNo || null},
        purchase_shipping = ${input.purchaseShipping},
        note = ${input.note || null}, updated_at = now()
      WHERE id = ${id} AND voided_at IS NULL RETURNING id
    `;
    await writeAudit(user, "sample_cost.update", "sample_cost_batch", id, "修改采样成本记录", { before, after: input }, requestIp(request));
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
    const [record] = await sql`SELECT id FROM sample_cost_batches WHERE id = ${id} AND voided_at IS NULL`;
    if (!record) return Response.json({ ok: false, message: "采样记录不存在或已作废" }, { status: 404 });
    const [activeReturns] = await sql`SELECT count(*)::int AS count FROM sample_return_records WHERE cost_batch_id = ${id} AND voided_at IS NULL`;
    if (Number(activeReturns.count) > 0) {
      return Response.json({ ok: false, message: "该采样记录仍有关联退样，请先作废相关退样记录" }, { status: 409 });
    }
    await sql.begin(async (tx) => {
      await tx`UPDATE sample_cost_batches SET voided_at = now(), voided_by = ${user.id}, void_reason = ${input.reason}, updated_at = now() WHERE id = ${id}`;
      await tx`UPDATE sample_cost_items SET voided_at = now() WHERE cost_batch_id = ${id} AND voided_at IS NULL`;
    });
    await writeAudit(user, "sample_cost.void", "sample_cost_batch", id, `作废采样成本记录：${input.reason}`, undefined, requestIp(request));
    return ok({ voided: true });
  } catch (error) {
    return apiError(error);
  }
}
