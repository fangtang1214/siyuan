import { apiError, created, requestIp } from "@/lib/api";
import { requireUser, validateCsrf } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { insertProofRows } from "@/lib/sample-cost-db";
import {
  readPayloadAndProofs,
  removeSavedProofs,
  requireProofFiles,
  returnRecordSchema,
  saveProofFiles,
} from "@/lib/sample-costs";

export async function POST(request: Request) {
  let savedProofs: Awaited<ReturnType<typeof saveProofFiles>> = [];
  try {
    await validateCsrf(request);
    const user = await requireUser("products:edit");
    const { payload, files } = await readPayloadAndProofs<unknown>(request);
    const input = returnRecordSchema.parse(payload);
    requireProofFiles(files, input.returnShipping > 0);
    savedProofs = await saveProofFiles(files);
    const sql = getDb();
    const [product] = await sql`SELECT id, sku FROM products WHERE id = ${input.productId}`;
    if (!product) {
      await removeSavedProofs(savedProofs); savedProofs = [];
      return Response.json({ ok: false, message: "商品不存在" }, { status: 404 });
    }
    if (input.costBatchId) {
      const [batch] = await sql`
        SELECT id FROM sample_cost_batches
        WHERE id = ${input.costBatchId} AND product_id = ${input.productId} AND voided_at IS NULL
      `;
      if (!batch) {
        await removeSavedProofs(savedProofs); savedProofs = [];
        return Response.json({ ok: false, message: "采样批次不存在或已作废" }, { status: 404 });
      }
    }
    const uniqueSampleIds = [...new Set(input.sampleIds)];
    const samples = await sql`
      SELECT s.id, s.code, s.status, s.current_department_id, s.current_location_id
      FROM samples s
      WHERE s.id IN ${sql(uniqueSampleIds)} AND s.product_id = ${input.productId}
        AND NOT EXISTS (SELECT 1 FROM sample_return_items ri WHERE ri.sample_id = s.id AND ri.voided_at IS NULL)
        AND (
          (${input.costBatchId || null}::uuid IS NOT NULL AND EXISTS (
            SELECT 1 FROM sample_cost_items ci
            WHERE ci.sample_id = s.id AND ci.cost_batch_id = ${input.costBatchId || null} AND ci.voided_at IS NULL
          ))
          OR (${input.costBatchId || null}::uuid IS NULL AND NOT EXISTS (
            SELECT 1 FROM sample_cost_items ci WHERE ci.sample_id = s.id AND ci.voided_at IS NULL
          ))
        )
    `;
    if (samples.length !== uniqueSampleIds.length) {
      await removeSavedProofs(savedProofs); savedProofs = [];
      return Response.json({ ok: false, message: "部分样品不属于该采样批次、已经退样或已有关联的退样记录" }, { status: 409 });
    }
    const returnId = await sql.begin(async (tx) => {
      const [record] = await tx`
        INSERT INTO sample_return_records (
          product_id, cost_batch_id, returned_at, return_shipping,
          expected_refund, no_refund, note, created_by
        ) VALUES (
          ${input.productId}, ${input.costBatchId || null}, ${input.returnedAt},
          ${input.returnShipping}, ${input.noRefund ? 0 : input.expectedRefund},
          ${input.noRefund}, ${input.note || null}, ${user.id}
        ) RETURNING id
      `;
      for (const sample of samples) {
        await tx`INSERT INTO sample_return_items(return_id, sample_id) VALUES(${record.id}, ${sample.id})`;
        if (sample.status !== "returned") {
          await tx`
            UPDATE samples SET status = 'returned', current_department_id = null,
              current_location_id = null, updated_at = now()
            WHERE id = ${sample.id}
          `;
          await tx`
            INSERT INTO sample_movements (
              sample_id, from_status, from_department_id, from_location_id,
              to_status, operator_id, remark, sample_return_id
            ) VALUES (
              ${sample.id}, ${sample.status}, ${sample.currentDepartmentId}, ${sample.currentLocationId},
              'returned', ${user.id}, ${input.note || "退样登记"}, ${record.id}
            )
          `;
        }
      }
      await insertProofRows(tx, savedProofs, { returnId: String(record.id) }, user.id);
      return String(record.id);
    });
    savedProofs = [];
    await writeAudit(user, "sample_return.create", "sample_return", returnId, `商品 ${product.sku} 退样 ${samples.length} 件`, input, requestIp(request));
    return created({ id: returnId });
  } catch (error) {
    await removeSavedProofs(savedProofs);
    return apiError(error);
  }
}
