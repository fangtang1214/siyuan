import { z, ZodError } from "zod";
import { apiError, ok, readJson, requestIp } from "@/lib/api";
import { requireUser, validateCsrf } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { writeAudit } from "@/lib/audit";

const schema = z.object({
  sampleAmount: z.coerce.number().min(0, "单件样品金额不能小于 0").max(99_999_999, "单件样品金额过大"),
  reason: z.string().trim().min(1, "请填写修改原因").max(500, "修改原因最多 500 个字"),
});

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await validateCsrf(request);
    const user = await requireUser("products:edit");
    const { id } = await context.params;
    const input = schema.parse(await readJson(request));
    const sql = getDb();
    const result = await sql.begin(async (tx) => {
      const [item] = await tx`
        SELECT i.cost_batch_id, i.sample_amount, s.code, p.sku,
               b.purchase_shipping, b.voided_at
        FROM sample_cost_items i
        JOIN sample_cost_batches b ON b.id = i.cost_batch_id
        JOIN samples s ON s.id = i.sample_id
        JOIN products p ON p.id = s.product_id
        WHERE i.sample_id = ${id} AND i.voided_at IS NULL
        FOR UPDATE OF i, b
      `;
      if (!item || item.voidedAt) return null;
      const [other] = await tx`
        SELECT coalesce(sum(sample_amount), 0)::numeric AS amount
        FROM sample_cost_items
        WHERE cost_batch_id = ${item.costBatchId} AND sample_id <> ${id} AND voided_at IS NULL
      `;
      const sampleAmount = Math.round(input.sampleAmount * 100) / 100;
      const batchSampleAmount = (Math.round(Number(other.amount) * 100) + Math.round(sampleAmount * 100)) / 100;
      if (batchSampleAmount + Number(item.purchaseShipping) <= 0) {
        throw new ZodError([{ code: "custom", path: ["sampleAmount"], message: "该批次至少要保留样品金额或采购运费中的一项支出" }]);
      }
      await tx`
        UPDATE sample_cost_items SET sample_amount = ${sampleAmount}
        WHERE sample_id = ${id} AND cost_batch_id = ${item.costBatchId} AND voided_at IS NULL
      `;
      await tx`
        UPDATE sample_cost_batches SET sample_amount = ${batchSampleAmount}, updated_at = now()
        WHERE id = ${item.costBatchId} AND voided_at IS NULL
      `;
      return {
        costBatchId: String(item.costBatchId),
        code: String(item.code),
        sku: String(item.sku),
        beforeAmount: Number(item.sampleAmount).toFixed(2),
        sampleAmount: sampleAmount.toFixed(2),
        batchSampleAmount: batchSampleAmount.toFixed(2),
      };
    });
    if (!result) return Response.json({ ok: false, message: "该样品没有有效的付费采样记录" }, { status: 404 });
    await writeAudit(
      user,
      "sample_cost.item_update",
      "sample",
      id,
      `修改 ${result.sku} / ${result.code} 单件样品金额：¥${result.beforeAmount} → ¥${result.sampleAmount}；原因：${input.reason}`,
      { reason: input.reason, beforeAmount: result.beforeAmount, afterAmount: result.sampleAmount, costBatchId: result.costBatchId, batchSampleAmount: result.batchSampleAmount },
      requestIp(request),
    );
    return ok(result);
  } catch (error) {
    return apiError(error);
  }
}
