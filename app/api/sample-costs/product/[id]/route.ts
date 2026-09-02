import { apiError, ok } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";

type RecordRow = Record<string, unknown>;
type ProofView = ReturnType<typeof proofsFor>[number];

function proofsFor(rows: RecordRow[], key: "costBatchId" | "returnId" | "refundId", id: string) {
  return rows.filter((proof) => proof[key] === id).map((proof) => ({
    id: String(proof.id),
    originalName: String(proof.originalName),
    sizeBytes: Number(proof.sizeBytes),
    width: Number(proof.width),
    height: Number(proof.height),
    url: `/api/sample-cost-proofs/${proof.id}`,
    thumbnailUrl: `/api/sample-cost-proofs/${proof.id}?thumbnail=1`,
  }));
}

export async function GET(_: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await requireUser("products:view");
    const { id } = await context.params;
    const sql = getDb();
    const [product] = await sql`SELECT id, sku, name, image_urls, store_name, archived FROM products WHERE id = ${id}`;
    if (!product) return Response.json({ ok: false, message: "商品不存在" }, { status: 404 });
    const batches = await sql`
      SELECT b.*, u.name AS created_by_name,
             coalesce(json_agg(json_build_object(
               'id', s.id, 'code', s.code, 'spec', s.spec, 'status', s.status,
               'arrivedAt', s.arrived_at, 'archived', s.archived, 'sampleAmount', i.sample_amount
             ) ORDER BY s.code) FILTER (WHERE s.id IS NOT NULL), '[]') AS samples
      FROM sample_cost_batches b
      LEFT JOIN users u ON u.id = b.created_by
      LEFT JOIN sample_cost_items i ON i.cost_batch_id = b.id AND i.voided_at IS NULL
      LEFT JOIN samples s ON s.id = i.sample_id
      WHERE b.product_id = ${id}
      GROUP BY b.id, u.name
      ORDER BY b.sampled_at DESC, b.created_at DESC
    `;
    const returns = await sql`
      SELECT r.*, u.name AS created_by_name,
             coalesce(json_agg(json_build_object(
               'id', s.id, 'code', s.code, 'spec', s.spec, 'status', s.status,
               'arrivedAt', s.arrived_at, 'archived', s.archived
             ) ORDER BY s.code) FILTER (WHERE s.id IS NOT NULL), '[]') AS samples
      FROM sample_return_records r
      LEFT JOIN users u ON u.id = r.created_by
      LEFT JOIN sample_return_items i ON i.return_id = r.id AND i.voided_at IS NULL
      LEFT JOIN samples s ON s.id = i.sample_id
      WHERE r.product_id = ${id}
      GROUP BY r.id, u.name
      ORDER BY r.returned_at DESC, r.created_at DESC
    `;
    const returnIds = returns.map((row) => String(row.id));
    const refunds = returnIds.length ? await sql`
      SELECT f.*, u.name AS created_by_name
      FROM sample_refund_records f
      LEFT JOIN users u ON u.id = f.created_by
      WHERE f.return_id IN ${sql(returnIds)}
      ORDER BY f.received_at DESC, f.created_at DESC
    ` : [];
    const batchIds = batches.map((row) => String(row.id));
    const refundIds = refunds.map((row) => String(row.id));
    const proofs = (batchIds.length || returnIds.length || refundIds.length) ? await sql`
      SELECT id, cost_batch_id, return_id, refund_id, original_name, size_bytes, width, height
      FROM sample_cost_proofs
      WHERE (${batchIds.length > 0} AND cost_batch_id IN ${sql(batchIds.length ? batchIds : ["00000000-0000-0000-0000-000000000000"])})
         OR (${returnIds.length > 0} AND return_id IN ${sql(returnIds.length ? returnIds : ["00000000-0000-0000-0000-000000000000"])})
         OR (${refundIds.length > 0} AND refund_id IN ${sql(refundIds.length ? refundIds : ["00000000-0000-0000-0000-000000000000"])})
    ` : [];
    const refundRows: Array<RecordRow & { proofs: ProofView[] }> = (refunds as RecordRow[]).map((row) => ({
      ...row,
      proofs: proofsFor(proofs as RecordRow[], "refundId", String(row.id)),
    }));
    const returnRows: Array<RecordRow & { status: string; receivedRefund: string; shippingCompensation: string; pendingRefund: string; refunds: Array<RecordRow & { proofs: ProofView[] }>; proofs: ProofView[] }> = (returns as RecordRow[]).map((row) => {
      const linkedRefunds = refundRows.filter((refund) => String(refund.returnId) === String(row.id));
      const receivedRefund = linkedRefunds.filter((refund) => !refund.voidedAt).reduce((sum, refund) => sum + Number(refund.refundAmount), 0);
      const shippingCompensation = linkedRefunds.filter((refund) => !refund.voidedAt).reduce((sum, refund) => sum + Number(refund.shippingCompensation), 0);
      const expectedRefund = Number(row.expectedRefund);
      const status = row.voidedAt ? "voided" : row.noRefund ? "no_refund" : row.refundFailed ? "failed" : receivedRefund >= expectedRefund ? "received" : receivedRefund > 0 ? "partial" : "pending";
      return {
        ...row,
        status,
        receivedRefund: receivedRefund.toFixed(2),
        shippingCompensation: shippingCompensation.toFixed(2),
        pendingRefund: row.noRefund || row.refundFailed ? "0.00" : Math.max(0, expectedRefund - receivedRefund).toFixed(2),
        refunds: linkedRefunds,
        proofs: proofsFor(proofs as RecordRow[], "returnId", String(row.id)),
      };
    });
    const batchRows: Array<RecordRow & { returns: typeof returnRows; proofs: ProofView[] }> = (batches as RecordRow[]).map((row) => ({
      ...row,
      returns: returnRows.filter((item) => String(item.costBatchId || "") === String(row.id)),
      proofs: proofsFor(proofs as RecordRow[], "costBatchId", String(row.id)),
    }));
    const freeReturns = returnRows.filter((row) => !row.costBatchId);
    const availableSamples = await sql`
      SELECT s.id, s.code, s.spec, s.status, s.arrived_at, s.archived,
             EXISTS (SELECT 1 FROM sample_return_items ri WHERE ri.sample_id = s.id AND ri.voided_at IS NULL) AS has_active_return
      FROM samples s
      WHERE s.product_id = ${id}
        AND NOT EXISTS (SELECT 1 FROM sample_cost_items i WHERE i.sample_id = s.id AND i.voided_at IS NULL)
      ORDER BY s.created_at DESC
    `;
    const activeBatches = batchRows.filter((row) => !row.voidedAt);
    const activeReturns = returnRows.filter((row) => !row.voidedAt);
    const activeRefunds = refundRows.filter((row) => !row.voidedAt && activeReturns.some((item) => String(item.id) === String(row.returnId)));
    const samplingSpend = activeBatches.reduce((sum, row) => sum + Number(row.sampleAmount) + Number(row.purchaseShipping), 0);
    const returnShipping = activeReturns.reduce((sum, row) => sum + Number(row.returnShipping), 0);
    const refundAmount = activeRefunds.reduce((sum, row) => sum + Number(row.refundAmount), 0);
    const shippingCompensation = activeRefunds.reduce((sum, row) => sum + Number(row.shippingCompensation), 0);
    const pendingRefund = activeReturns.reduce((sum, row) => sum + Number(row.pendingRefund), 0);
    return ok({
      product,
      batches: batchRows,
      freeReturns,
      availableSamples,
      totals: {
        samplingSpend: samplingSpend.toFixed(2),
        returnShipping: returnShipping.toFixed(2),
        refundAmount: refundAmount.toFixed(2),
        shippingCompensation: shippingCompensation.toFixed(2),
        pendingRefund: pendingRefund.toFixed(2),
        netCost: (samplingSpend + returnShipping - refundAmount - shippingCompensation).toFixed(2),
      },
    });
  } catch (error) {
    return apiError(error);
  }
}
