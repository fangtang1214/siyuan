import type postgres from "postgres";
import type { PaidSamplingInput, SavedProof } from "./sample-costs";

type TransactionSql = postgres.TransactionSql<Record<string, unknown>>;

export function allocateSampleAmounts(totalAmount: number, itemCount: number) {
  if (!Number.isFinite(totalAmount) || totalAmount < 0) throw new Error("样品金额不能小于 0");
  if (!Number.isInteger(itemCount) || itemCount < 1) throw new Error("样品数量必须大于 0");
  const totalCents = Math.round(totalAmount * 100);
  const baseCents = Math.floor(totalCents / itemCount);
  return Array.from({ length: itemCount }, (_, index) => (
    index === itemCount - 1 ? totalCents - baseCents * (itemCount - 1) : baseCents
  ) / 100);
}

export async function insertProofRows(
  tx: TransactionSql,
  proofs: SavedProof[],
  target: { costBatchId?: string; returnId?: string; refundId?: string },
  userId: string,
) {
  for (const proof of proofs) {
    await tx`
      INSERT INTO sample_cost_proofs (
        cost_batch_id, return_id, refund_id, storage_path, thumbnail_path,
        original_name, mime_type, size_bytes, width, height, created_by
      ) VALUES (
        ${target.costBatchId || null}, ${target.returnId || null}, ${target.refundId || null},
        ${proof.storagePath}, ${proof.thumbnailPath}, ${proof.originalName}, ${proof.mimeType},
        ${proof.sizeBytes}, ${proof.width}, ${proof.height}, ${userId}
      )
    `;
  }
}

export async function createSamplingCostBatch(
  tx: TransactionSql,
  input: PaidSamplingInput,
  productId: string,
  sampleIds: string[],
  userId: string,
  proofs: SavedProof[],
) {
  const [batch] = await tx`
    INSERT INTO sample_cost_batches (
      product_id, sampled_at, channel, custom_channel, order_no,
      sample_amount, purchase_shipping, note, created_by
    ) VALUES (
      ${productId}, ${input.sampledAt}, ${input.channel}, ${input.customChannel || null},
      ${input.orderNo || null}, ${input.sampleAmount}, ${input.purchaseShipping},
      ${input.note || null}, ${userId}
    ) RETURNING id
  `;
  const itemAmounts = allocateSampleAmounts(input.sampleAmount, sampleIds.length);
  for (const [index, sampleId] of sampleIds.entries()) {
    await tx`INSERT INTO sample_cost_items(cost_batch_id, sample_id, sample_amount) VALUES(${batch.id}, ${sampleId}, ${itemAmounts[index]})`;
  }
  await insertProofRows(tx, proofs, { costBatchId: String(batch.id) }, userId);
  return String(batch.id);
}
