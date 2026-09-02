import { apiError, created, requestIp } from "@/lib/api";
import { requireUser, validateCsrf } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { insertProofRows } from "@/lib/sample-cost-db";
import {
  readPayloadAndProofs,
  refundRecordSchema,
  removeSavedProofs,
  requireProofFiles,
  saveProofFiles,
} from "@/lib/sample-costs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  let savedProofs: Awaited<ReturnType<typeof saveProofFiles>> = [];
  try {
    await validateCsrf(request);
    const user = await requireUser("products:edit");
    const { id } = await context.params;
    const { payload, files } = await readPayloadAndProofs<unknown>(request);
    const input = refundRecordSchema.parse(payload);
    requireProofFiles(files, true);
    savedProofs = await saveProofFiles(files);
    const sql = getDb();
    const [returnRecord] = await sql`
      SELECT r.id, r.no_refund, r.voided_at, p.sku
      FROM sample_return_records r JOIN products p ON p.id = r.product_id
      WHERE r.id = ${id}
    `;
    if (!returnRecord || returnRecord.voidedAt) {
      await removeSavedProofs(savedProofs); savedProofs = [];
      return Response.json({ ok: false, message: "退样记录不存在或已作废" }, { status: 404 });
    }
    if (returnRecord.noRefund) {
      await removeSavedProofs(savedProofs); savedProofs = [];
      return Response.json({ ok: false, message: "该退样记录已标记为无需退款" }, { status: 409 });
    }
    const refundId = await sql.begin(async (tx) => {
      const [refund] = await tx`
        INSERT INTO sample_refund_records (
          return_id, received_at, refund_amount, shipping_compensation, note, created_by
        ) VALUES (
          ${id}, ${input.receivedAt}, ${input.refundAmount}, ${input.shippingCompensation},
          ${input.note || null}, ${user.id}
        ) RETURNING id
      `;
      await tx`UPDATE sample_return_records SET refund_failed = false, updated_at = now() WHERE id = ${id}`;
      await insertProofRows(tx, savedProofs, { refundId: String(refund.id) }, user.id);
      return String(refund.id);
    });
    savedProofs = [];
    await writeAudit(user, "sample_refund.create", "sample_refund", refundId, `商品 ${returnRecord.sku} 登记退款到账 ¥${(input.refundAmount + input.shippingCompensation).toFixed(2)}`, input, requestIp(request));
    return created({ id: refundId });
  } catch (error) {
    await removeSavedProofs(savedProofs);
    return apiError(error);
  }
}
