import { apiError } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { activeLocationLabel, statusLabel } from "@/lib/constants";
import { sampleCostChannelLabel } from "@/lib/sample-cost-values";
import { createXlsx } from "@/lib/xlsx";

export async function GET(request: Request) {
  try {
    const url = new URL(request.url); const type = url.searchParams.get("type") || "samples";
    const permission = ["products", "sample-cost-summary", "sample-cost-ledger"].includes(type) ? "products:export" : "samples:export";
    await requireUser(permission); const sql = getDb();
    let workbook: Uint8Array;
    if (type === "sample-cost-summary") {
      const rows = await sql`
        WITH batch_item_totals AS (
          SELECT cost_batch_id, count(*)::int AS sample_count FROM sample_cost_items WHERE voided_at IS NULL GROUP BY cost_batch_id
        ), batch_totals AS (
          SELECT b.product_id, count(*)::int AS batch_count, coalesce(sum(i.sample_count), 0)::int AS paid_sample_count,
                 coalesce(sum(b.sample_amount), 0)::numeric AS sample_amount,
                 coalesce(sum(b.purchase_shipping), 0)::numeric AS purchase_shipping,
                 min(b.sampled_at) AS first_sampled_at, max(b.sampled_at) AS latest_sampled_at
          FROM sample_cost_batches b
          LEFT JOIN batch_item_totals i ON i.cost_batch_id = b.id
          WHERE b.voided_at IS NULL GROUP BY b.product_id
        ), refund_per_return AS (
          SELECT f.return_id, coalesce(sum(f.refund_amount), 0)::numeric AS refund_amount,
                 coalesce(sum(f.shipping_compensation), 0)::numeric AS shipping_compensation
          FROM sample_refund_records f WHERE f.voided_at IS NULL GROUP BY f.return_id
        ), return_item_totals AS (
          SELECT return_id, count(*)::int AS sample_count FROM sample_return_items WHERE voided_at IS NULL GROUP BY return_id
        ), return_totals AS (
          SELECT r.product_id, count(*)::int AS return_count, coalesce(sum(i.sample_count), 0)::int AS returned_sample_count,
                 coalesce(sum(r.return_shipping), 0)::numeric AS return_shipping,
                 coalesce(sum(coalesce(f.refund_amount, 0)), 0)::numeric AS refund_amount,
                 coalesce(sum(coalesce(f.shipping_compensation, 0)), 0)::numeric AS shipping_compensation,
                 coalesce(sum(CASE WHEN r.no_refund OR r.refund_failed THEN 0 ELSE greatest(r.expected_refund - coalesce(f.refund_amount, 0), 0) END), 0)::numeric AS pending_refund
          FROM sample_return_records r
          LEFT JOIN return_item_totals i ON i.return_id = r.id
          LEFT JOIN refund_per_return f ON f.return_id = r.id
          WHERE r.voided_at IS NULL GROUP BY r.product_id
        ), totals AS (
          SELECT coalesce(b.product_id, r.product_id) AS product_id, coalesce(b.batch_count, 0) AS batch_count,
                 coalesce(b.paid_sample_count, 0) AS paid_sample_count, coalesce(r.return_count, 0) AS return_count,
                 coalesce(r.returned_sample_count, 0) AS returned_sample_count, coalesce(b.sample_amount, 0) AS sample_amount,
                 coalesce(b.purchase_shipping, 0) AS purchase_shipping, coalesce(r.return_shipping, 0) AS return_shipping,
                 coalesce(r.refund_amount, 0) AS refund_amount, coalesce(r.shipping_compensation, 0) AS shipping_compensation,
                 coalesce(r.pending_refund, 0) AS pending_refund, b.first_sampled_at, b.latest_sampled_at
          FROM batch_totals b FULL JOIN return_totals r ON r.product_id = b.product_id
        )
        SELECT p.sku, p.name, p.store_name, p.archived, t.*,
               (t.sample_amount + t.purchase_shipping + t.return_shipping)::numeric AS cumulative_outlay,
               (t.sample_amount + t.purchase_shipping + t.return_shipping - t.refund_amount - t.shipping_compensation)::numeric AS net_cost
        FROM totals t JOIN products p ON p.id = t.product_id
        WHERE t.sample_amount <> 0 OR t.purchase_shipping <> 0 OR t.return_shipping <> 0
           OR t.refund_amount <> 0 OR t.shipping_compensation <> 0 OR t.pending_refund <> 0
        ORDER BY t.latest_sampled_at DESC NULLS LAST, p.sku
        LIMIT 50000
      `;
      const formatted = rows.map((row) => ({ ...row, archivedText: row.archived ? "已归档" : "当前商品" }));
      workbook = createXlsx("采样成本商品汇总", [
        { header: "货号", key: "sku", width: 18 }, { header: "商品名称", key: "name", width: 28 }, { header: "店铺名", key: "storeName", width: 22 }, { header: "商品状态", key: "archivedText", width: 12 },
        { header: "采样批次", key: "batchCount", width: 12 }, { header: "付费样品件数", key: "paidSampleCount", width: 14 }, { header: "退样次数", key: "returnCount", width: 12 }, { header: "退样件数", key: "returnedSampleCount", width: 12 },
        { header: "样品金额", key: "sampleAmount", width: 14 }, { header: "采购运费", key: "purchaseShipping", width: 14 }, { header: "退货运费", key: "returnShipping", width: 14 }, { header: "累计支出", key: "cumulativeOutlay", width: 14 },
        { header: "商品退款", key: "refundAmount", width: 14 }, { header: "运费补偿", key: "shippingCompensation", width: 14 }, { header: "待退款", key: "pendingRefund", width: 14 }, { header: "实际净成本", key: "netCost", width: 14 },
        { header: "首次采样日期", key: "firstSampledAt", width: 15 }, { header: "最近采样日期", key: "latestSampledAt", width: 15 },
      ], formatted as unknown as Record<string, unknown>[]);
    } else if (type === "sample-cost-ledger") {
      const rows = await sql`
        WITH refund_per_return AS (
          SELECT f.return_id, coalesce(sum(f.refund_amount), 0)::numeric AS refund_amount
          FROM sample_refund_records f WHERE f.voided_at IS NULL GROUP BY f.return_id
        )
        SELECT b.sampled_at AS event_date, b.created_at, '采样支出'::text AS record_type,
               CASE WHEN b.voided_at IS NULL THEN '有效' ELSE '已作废' END AS record_status,
               p.sku, p.name, p.archived,
               (SELECT string_agg(s.code, '、' ORDER BY s.code) FROM sample_cost_items i JOIN samples s ON s.id = i.sample_id WHERE i.cost_batch_id = b.id AND i.voided_at IS NULL) AS sample_codes,
               b.channel, b.custom_channel, b.order_no, b.sample_amount, b.purchase_shipping,
               0::numeric AS return_shipping, 0::numeric AS expected_refund, 0::numeric AS refund_amount,
               0::numeric AS shipping_compensation, b.note, u.name AS operator_name,
               (SELECT count(*)::int FROM sample_cost_proofs proof WHERE proof.cost_batch_id = b.id) AS proof_count,
               b.void_reason
        FROM sample_cost_batches b JOIN products p ON p.id = b.product_id LEFT JOIN users u ON u.id = b.created_by
        UNION ALL
        SELECT r.returned_at, r.created_at, '退样记录',
               CASE WHEN r.voided_at IS NOT NULL THEN '已作废' WHEN r.no_refund THEN '无需退款' WHEN r.refund_failed THEN '退款失败'
                    WHEN coalesce(f.refund_amount, 0) >= r.expected_refund THEN '已到账'
                    WHEN coalesce(f.refund_amount, 0) > 0 THEN '部分到账' ELSE '待退款' END,
               p.sku, p.name, p.archived,
               (SELECT string_agg(s.code, '、' ORDER BY s.code) FROM sample_return_items i JOIN samples s ON s.id = i.sample_id WHERE i.return_id = r.id AND i.voided_at IS NULL),
               b.channel, b.custom_channel, b.order_no, 0::numeric, 0::numeric, r.return_shipping, r.expected_refund,
               0::numeric, 0::numeric, r.note, u.name,
               (SELECT count(*)::int FROM sample_cost_proofs proof WHERE proof.return_id = r.id), r.void_reason
        FROM sample_return_records r JOIN products p ON p.id = r.product_id
        LEFT JOIN sample_cost_batches b ON b.id = r.cost_batch_id LEFT JOIN users u ON u.id = r.created_by
        LEFT JOIN refund_per_return f ON f.return_id = r.id
        UNION ALL
        SELECT f.received_at, f.created_at, '退款到账',
               CASE WHEN f.voided_at IS NOT NULL THEN '已作废' WHEN r.voided_at IS NOT NULL THEN '退样已作废' ELSE '有效' END,
               p.sku, p.name, p.archived,
               (SELECT string_agg(s.code, '、' ORDER BY s.code) FROM sample_return_items i JOIN samples s ON s.id = i.sample_id WHERE i.return_id = r.id AND i.voided_at IS NULL),
               b.channel, b.custom_channel, b.order_no, 0::numeric, 0::numeric, 0::numeric, 0::numeric,
               f.refund_amount, f.shipping_compensation, f.note, u.name,
               (SELECT count(*)::int FROM sample_cost_proofs proof WHERE proof.refund_id = f.id), f.void_reason
        FROM sample_refund_records f JOIN sample_return_records r ON r.id = f.return_id
        JOIN products p ON p.id = r.product_id LEFT JOIN sample_cost_batches b ON b.id = r.cost_batch_id
        LEFT JOIN users u ON u.id = f.created_by
        ORDER BY event_date DESC, created_at DESC
        LIMIT 50000
      `;
      const formatted = rows.map((row) => ({
        ...row,
        archivedText: row.archived ? "已归档" : "当前商品",
        channelText: row.channel ? sampleCostChannelLabel(String(row.channel), row.customChannel ? String(row.customChannel) : undefined) : "免费样品",
      }));
      workbook = createXlsx("采样成本收支流水", [
        { header: "业务日期", key: "eventDate", width: 15 }, { header: "记录类型", key: "recordType", width: 14 }, { header: "记录状态", key: "recordStatus", width: 14 },
        { header: "货号", key: "sku", width: 18 }, { header: "商品名称", key: "name", width: 28 }, { header: "商品状态", key: "archivedText", width: 12 }, { header: "实物编号", key: "sampleCodes", width: 38 },
        { header: "采样渠道", key: "channelText", width: 15 }, { header: "订单号", key: "orderNo", width: 22 }, { header: "样品金额", key: "sampleAmount", width: 14 }, { header: "采购运费", key: "purchaseShipping", width: 14 },
        { header: "退货运费", key: "returnShipping", width: 14 }, { header: "预计退款", key: "expectedRefund", width: 14 }, { header: "商品退款到账", key: "refundAmount", width: 16 }, { header: "运费补偿到账", key: "shippingCompensation", width: 16 },
        { header: "凭证数量", key: "proofCount", width: 12 }, { header: "登记人", key: "operatorName", width: 14 }, { header: "登记时间", key: "createdAt", width: 21 }, { header: "备注", key: "note", width: 28 }, { header: "作废原因", key: "voidReason", width: 28 },
      ], formatted as unknown as Record<string, unknown>[]);
    } else if (type === "products") {
      const rows = await sql`
        SELECT p.sku, p.name, c.name AS category_name, u.name AS business_contact_name, p.store_name, p.price,
               p.product_url,
               (SELECT pai.value FROM product_api_ids pai WHERE pai.product_id = p.id AND pai.is_current = true LIMIT 1) AS api_product_id,
               p.commission, p.store_rating, p.supply_chain, p.cooperation_mechanism,
               p.notes AS product_notes, p.created_at AS product_created_at, p.updated_at AS product_updated_at,
               (SELECT string_agg(DISTINCT department.name, '、')
                  FROM product_departments selected
                  JOIN departments department ON department.id = selected.department_id
                 WHERE selected.product_id = p.id) AS departments,
               (SELECT string_agg(DISTINCT tag.name, '、')
                  FROM product_tags selected_tag
                  JOIN tags tag ON tag.id = selected_tag.tag_id
                 WHERE selected_tag.product_id = p.id) AS tags,
               s.code AS sample_code, s.spec AS sample_spec, s.arrived_at AS sample_arrived_at,
               s.status AS sample_status, s.note AS sample_note, s.updated_at AS sample_updated_at,
               sample_department.name AS sample_department_name, sample_location.name AS sample_location_name
        FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN users u ON u.id = p.business_contact_id
        LEFT JOIN samples s ON s.product_id = p.id AND s.archived = false
        LEFT JOIN departments sample_department ON sample_department.id = s.current_department_id
        LEFT JOIN locations sample_location ON sample_location.id = s.current_location_id
        WHERE p.archived = false
        ORDER BY p.created_at DESC, s.created_at, s.code
        LIMIT 50000
      `;
      const formatted = rows.map((row) => ({
        ...row,
        sampleStatusText: row.sampleCode && row.sampleStatus ? statusLabel(String(row.sampleStatus)) : "",
        samplePlace: row.sampleCode && row.sampleStatus ? activeLocationLabel({
          status: String(row.sampleStatus),
          department_name: row.sampleDepartmentName ? String(row.sampleDepartmentName) : null,
          location_name: row.sampleLocationName ? String(row.sampleLocationName) : null,
        }) : "",
      }));
      workbook = createXlsx("商品与样品明细", [
        { header: "货号", key: "sku", width: 18 }, { header: "商品名称", key: "name", width: 28 }, { header: "分类", key: "categoryName", width: 14 },
        { header: "选品部门", key: "departments", width: 24 }, { header: "商务对接人", key: "businessContactName", width: 16 }, { header: "店铺名", key: "storeName", width: 22 },
        { header: "价格", key: "price", width: 12 }, { header: "商品链接", key: "productUrl", width: 36 }, { header: "商品 ID", key: "apiProductId", width: 20 }, { header: "佣金 / 服务费率", key: "commission", width: 16 },
        { header: "店铺评分", key: "storeRating", width: 12 }, { header: "供应链/机构", key: "supplyChain", width: 20 }, { header: "合作机制", key: "cooperationMechanism", width: 28 },
        { header: "标签", key: "tags", width: 18 }, { header: "商品备注", key: "productNotes", width: 28 }, { header: "商品创建时间", key: "productCreatedAt", width: 21 }, { header: "商品更新时间", key: "productUpdatedAt", width: 21 },
        { header: "实物编号", key: "sampleCode", width: 24 }, { header: "样品规格", key: "sampleSpec", width: 16 }, { header: "到样日期", key: "sampleArrivedAt", width: 14 },
        { header: "当前状态", key: "sampleStatusText", width: 14 }, { header: "当前位置", key: "samplePlace", width: 24 }, { header: "样品备注", key: "sampleNote", width: 28 }, { header: "样品最后更新", key: "sampleUpdatedAt", width: 21 },
      ], formatted as unknown as Record<string, unknown>[]);
    } else if (type === "movements") {
      const rows = await sql`
        SELECT m.created_at, s.code, p.sku, p.name AS product_name, m.from_status, m.to_status,
               fd.name AS from_department_name, fl.name AS from_location_name, td.name AS to_department_name,
               tl.name AS to_location_name, u.name AS operator_name, m.remark
        FROM sample_movements m JOIN samples s ON s.id = m.sample_id JOIN products p ON p.id = s.product_id
        LEFT JOIN departments fd ON fd.id = m.from_department_id LEFT JOIN locations fl ON fl.id = m.from_location_id
        LEFT JOIN departments td ON td.id = m.to_department_id LEFT JOIN locations tl ON tl.id = m.to_location_id LEFT JOIN users u ON u.id = m.operator_id
        ORDER BY m.created_at DESC
        LIMIT 50000
      `;
      const formatted = rows.map((row) => ({ ...row, fromStatusText: row.fromStatus ? statusLabel(String(row.fromStatus)) : "首次登记", toStatusText: statusLabel(String(row.toStatus)), fromPlace: [row.fromDepartmentName, row.fromLocationName].filter(Boolean).join(" · ") || "—", toPlace: row.toStatus === "active" ? [row.toDepartmentName, row.toLocationName].filter(Boolean).join(" · ") : statusLabel(String(row.toStatus)) }));
      workbook = createXlsx("流转记录", [
        { header: "操作时间", key: "createdAt", width: 21 }, { header: "实物编号", key: "code", width: 24 }, { header: "货号", key: "sku", width: 18 }, { header: "商品名称", key: "productName", width: 26 },
        { header: "原状态", key: "fromStatusText", width: 14 }, { header: "原位置", key: "fromPlace", width: 22 }, { header: "新状态", key: "toStatusText", width: 14 }, { header: "新位置", key: "toPlace", width: 22 },
        { header: "操作人", key: "operatorName", width: 14 }, { header: "备注", key: "remark", width: 28 },
      ], formatted as unknown as Record<string, unknown>[]);
    } else {
      const rows = await sql`
        SELECT s.code, s.arrived_at, s.status, s.note, s.spec, p.sku, p.name AS product_name, p.store_name,
               d.name AS department_name, l.name AS location_name, s.updated_at
        FROM samples s JOIN products p ON p.id = s.product_id LEFT JOIN departments d ON d.id = s.current_department_id LEFT JOIN locations l ON l.id = s.current_location_id
        WHERE s.archived = false AND p.archived = false
        ORDER BY s.updated_at DESC
        LIMIT 50000
      `;
      const formatted = rows.map((row) => ({ ...row, statusText: statusLabel(String(row.status)), place: activeLocationLabel({ status: String(row.status), department_name: row.departmentName ? String(row.departmentName) : null, location_name: row.locationName ? String(row.locationName) : null }) }));
      workbook = createXlsx("实物样品", [
        { header: "实物编号", key: "code", width: 24 }, { header: "货号", key: "sku", width: 18 }, { header: "商品名称", key: "productName", width: 28 }, { header: "店铺名", key: "storeName", width: 22 },
        { header: "规格", key: "spec", width: 14 }, { header: "到样日期", key: "arrivedAt", width: 14 }, { header: "状态", key: "statusText", width: 14 }, { header: "当前位置", key: "place", width: 24 }, { header: "备注", key: "note", width: 24 }, { header: "最后更新", key: "updatedAt", width: 21 },
      ], formatted as unknown as Record<string, unknown>[]);
    }
    const date = new Date().toISOString().slice(0, 10); const filename = encodeURIComponent(`狐掌柜样品-${type}-${date}.xlsx`);
    return new Response(Buffer.from(workbook), { headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": `attachment; filename*=UTF-8''${filename}` } });
  } catch (error) { return apiError(error); }
}
