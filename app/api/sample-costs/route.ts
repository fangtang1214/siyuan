import { z } from "zod";
import { apiError, created, ok, requestIp } from "@/lib/api";
import { requireUser, validateCsrf } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { productSearchConditions } from "@/lib/search";
import { createSamplingCostBatch } from "@/lib/sample-cost-db";
import {
  paidSamplingSchema,
  readPayloadAndProofs,
  removeSavedProofs,
  requireProofFiles,
  saveProofFiles,
} from "@/lib/sample-costs";

const backfillSchema = z.object({
  productId: z.string().uuid(),
  sampleIds: z.array(z.string().uuid()).min(1, "请选择至少一件实物样品").max(500),
  details: paidSamplingSchema,
});

export async function GET(request: Request) {
  try {
    await requireUser("products:view");
    const sql = getDb();
    const url = new URL(request.url);
    const search = (url.searchParams.get("search") || "").trim();
    const searchFragment = productSearchConditions(sql, search);
    const channel = url.searchParams.get("channel") || null;
    const dateFrom = url.searchParams.get("dateFrom") || null;
    const dateTo = url.searchParams.get("dateTo") || null;
    const archive = url.searchParams.get("archive") || "all";
    const page = Math.max(1, Number(url.searchParams.get("page") || 1));
    const pageSize = Math.min(100, Math.max(10, Number(url.searchParams.get("pageSize") || 20)));
    const offset = (page - 1) * pageSize;
    const rows = await sql`
      WITH filtered_batches AS (
        SELECT b.*
        FROM sample_cost_batches b
        WHERE b.voided_at IS NULL
          AND (${channel}::text IS NULL OR b.channel = ${channel})
          AND (${dateFrom}::date IS NULL OR b.sampled_at >= ${dateFrom}::date)
          AND (${dateTo}::date IS NULL OR b.sampled_at <= ${dateTo}::date)
      ), batch_item_totals AS (
        SELECT i.cost_batch_id, count(*)::int AS sample_count
        FROM sample_cost_items i
        JOIN filtered_batches b ON b.id = i.cost_batch_id
        WHERE i.voided_at IS NULL
        GROUP BY i.cost_batch_id
      ), batch_totals AS (
        SELECT b.product_id,
               count(*)::int AS batch_count,
               coalesce(sum(b.sample_amount + b.purchase_shipping), 0)::numeric AS sampling_spend,
               coalesce(sum(b.sample_amount), 0)::numeric AS sample_amount,
               coalesce(sum(b.purchase_shipping), 0)::numeric AS purchase_shipping,
               coalesce(sum(i.sample_count), 0)::int AS paid_sample_count,
               max(b.sampled_at) AS latest_sampled_at
        FROM filtered_batches b
        LEFT JOIN batch_item_totals i ON i.cost_batch_id = b.id
        GROUP BY b.product_id
      ), filtered_returns AS (
        SELECT r.*
        FROM sample_return_records r
        WHERE r.voided_at IS NULL
          AND (
            (r.cost_batch_id IS NOT NULL AND EXISTS (SELECT 1 FROM filtered_batches b WHERE b.id = r.cost_batch_id))
            OR (r.cost_batch_id IS NULL AND ${channel}::text IS NULL AND ${dateFrom}::date IS NULL AND ${dateTo}::date IS NULL)
          )
      ), refund_per_return AS (
        SELECT f.return_id,
               coalesce(sum(f.refund_amount), 0)::numeric AS refund_amount,
               coalesce(sum(f.shipping_compensation), 0)::numeric AS shipping_compensation
        FROM sample_refund_records f
        JOIN filtered_returns r ON r.id = f.return_id
        WHERE f.voided_at IS NULL
        GROUP BY f.return_id
      ), return_item_totals AS (
        SELECT i.return_id, count(*)::int AS sample_count
        FROM sample_return_items i
        JOIN filtered_returns r ON r.id = i.return_id
        WHERE i.voided_at IS NULL
        GROUP BY i.return_id
      ), return_totals AS (
        SELECT r.product_id,
               count(*)::int AS return_count,
               coalesce(sum(i.sample_count), 0)::int AS returned_sample_count,
               coalesce(sum(r.return_shipping), 0)::numeric AS return_shipping,
               coalesce(sum(coalesce(f.refund_amount, 0)), 0)::numeric AS refund_amount,
               coalesce(sum(coalesce(f.shipping_compensation, 0)), 0)::numeric AS shipping_compensation,
               coalesce(sum(CASE WHEN r.no_refund OR r.refund_failed THEN 0 ELSE greatest(r.expected_refund - coalesce(f.refund_amount, 0), 0) END), 0)::numeric AS pending_refund
        FROM filtered_returns r
        LEFT JOIN return_item_totals i ON i.return_id = r.id
        LEFT JOIN refund_per_return f ON f.return_id = r.id
        GROUP BY r.product_id
      ), finances AS (
        SELECT coalesce(b.product_id, r.product_id) AS product_id,
               coalesce(b.batch_count, 0) AS batch_count,
               coalesce(b.paid_sample_count, 0) AS paid_sample_count,
               coalesce(r.return_count, 0) AS return_count,
               coalesce(r.returned_sample_count, 0) AS returned_sample_count,
               coalesce(b.sampling_spend, 0) AS sampling_spend,
               coalesce(b.sample_amount, 0) AS sample_amount,
               coalesce(b.purchase_shipping, 0) AS purchase_shipping,
               coalesce(r.return_shipping, 0) AS return_shipping,
               coalesce(r.refund_amount, 0) AS refund_amount,
               coalesce(r.shipping_compensation, 0) AS shipping_compensation,
               coalesce(r.pending_refund, 0) AS pending_refund,
               b.latest_sampled_at
        FROM batch_totals b FULL JOIN return_totals r ON r.product_id = b.product_id
      ), result AS (
        SELECT p.id, p.sku, p.name, p.image_urls, p.store_name, p.archived, f.*,
               (f.sampling_spend + f.return_shipping - f.refund_amount - f.shipping_compensation)::numeric AS net_cost
        FROM finances f JOIN products p ON p.id = f.product_id
        WHERE ${searchFragment}
          AND (f.sampling_spend <> 0 OR f.return_shipping <> 0 OR f.refund_amount <> 0 OR f.shipping_compensation <> 0 OR f.pending_refund <> 0)
          AND (${archive} = 'all' OR (${archive} = 'active' AND p.archived = false) OR (${archive} = 'archived' AND p.archived = true))
      )
      SELECT result.*,
             count(*) OVER()::int AS total,
             coalesce(sum(sampling_spend) OVER(), 0)::numeric AS all_sampling_spend,
             coalesce(sum(return_shipping) OVER(), 0)::numeric AS all_return_shipping,
             coalesce(sum(refund_amount) OVER(), 0)::numeric AS all_refund_amount,
             coalesce(sum(shipping_compensation) OVER(), 0)::numeric AS all_shipping_compensation,
             coalesce(sum(pending_refund) OVER(), 0)::numeric AS all_pending_refund,
             coalesce(sum(net_cost) OVER(), 0)::numeric AS all_net_cost
      FROM result
      ORDER BY latest_sampled_at DESC NULLS LAST, name
      LIMIT ${pageSize} OFFSET ${offset}
    `;
    const first = rows[0];
    return ok({
      rows,
      page,
      pageSize,
      total: Number(first?.total || 0),
      summary: {
        samplingSpend: String(first?.allSamplingSpend || 0),
        returnShipping: String(first?.allReturnShipping || 0),
        refundAmount: String(first?.allRefundAmount || 0),
        shippingCompensation: String(first?.allShippingCompensation || 0),
        pendingRefund: String(first?.allPendingRefund || 0),
        netCost: String(first?.allNetCost || 0),
      },
    });
  } catch (error) {
    return apiError(error);
  }
}

export async function POST(request: Request) {
  let savedProofs: Awaited<ReturnType<typeof saveProofFiles>> = [];
  try {
    await validateCsrf(request);
    const user = await requireUser("products:edit");
    const { payload, files } = await readPayloadAndProofs<unknown>(request);
    const input = backfillSchema.parse(payload);
    requireProofFiles(files, true);
    savedProofs = await saveProofFiles(files);
    const sql = getDb();
    const [product] = await sql`SELECT id, sku, name FROM products WHERE id = ${input.productId}`;
    if (!product) {
      await removeSavedProofs(savedProofs); savedProofs = [];
      return Response.json({ ok: false, message: "商品不存在" }, { status: 404 });
    }
    const samples = await sql`
      SELECT s.id FROM samples s
      WHERE s.id IN ${sql(input.sampleIds)} AND s.product_id = ${input.productId}
        AND NOT EXISTS (SELECT 1 FROM sample_cost_items i WHERE i.sample_id = s.id AND i.voided_at IS NULL)
    `;
    if (samples.length !== new Set(input.sampleIds).size) {
      await removeSavedProofs(savedProofs); savedProofs = [];
      return Response.json({ ok: false, message: "部分样品不存在、商品不一致或已经关联采样成本" }, { status: 409 });
    }
    const costBatchId = await sql.begin((tx) => createSamplingCostBatch(
      tx,
      input.details,
      input.productId,
      input.sampleIds,
      user.id,
      savedProofs,
    ));
    savedProofs = [];
    await writeAudit(user, "sample_cost.backfill", "sample_cost_batch", costBatchId, `补录商品 ${product.sku} 的采样成本，关联 ${input.sampleIds.length} 件样品`, input.details, requestIp(request));
    return created({ id: costBatchId });
  } catch (error) {
    await removeSavedProofs(savedProofs);
    return apiError(error);
  }
}
