import type postgres from "postgres";
import type { PaidSamplingInput, SavedProof } from "./sample-costs";

type TransactionSql = postgres.TransactionSql<Record<string, unknown>>;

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
  for (const sampleId of sampleIds) {
    await tx`INSERT INTO sample_cost_items(cost_batch_id, sample_id) VALUES(${batch.id}, ${sampleId})`;
  }
  await insertProofRows(tx, proofs, { costBatchId: String(batch.id) }, userId);
  return String(batch.id);
}

