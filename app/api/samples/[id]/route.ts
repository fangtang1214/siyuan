import bwipjs from "bwip-js/node";
import { z } from "zod";
import { apiError, ok, readJson, requestIp } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { SAMPLE_STATUSES, statusLabel } from "@/lib/constants";

const values = SAMPLE_STATUSES.map((item) => item.value) as [string, ...string[]];
const schema = z.object({
  status: z.enum(values),
  departmentId: z.string().uuid().optional().nullable(),
  locationId: z.string().uuid().optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
  note: z.string().trim().max(500).optional().nullable(),
  spec: z.string().trim().max(100).optional().nullable(),
});

async function findSample(id: string) {
  const sql = getDb();
  const rows = await sql`
    SELECT s.*, p.sku, p.name AS product_name, p.store_name, p.product_url, p.image_urls,
           p.price, p.commission, p.supply_chain, d.name AS department_name,
           l.name AS location_name, c.name AS category_name,
           cost_item.cost_batch_id, cost_item.sample_amount AS sample_cost_amount,
           cost_batch.purchase_shipping AS sample_cost_purchase_shipping,
           cost_batch.sampled_at AS sample_cost_sampled_at,
           cost_batch.channel AS sample_cost_channel,
           cost_batch.custom_channel AS sample_cost_custom_channel
    FROM samples s
    JOIN products p ON p.id = s.product_id
    LEFT JOIN departments d ON d.id = s.current_department_id
    LEFT JOIN locations l ON l.id = s.current_location_id
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN LATERAL (
      SELECT i.cost_batch_id, i.sample_amount
      FROM sample_cost_items i
      JOIN sample_cost_batches b ON b.id = i.cost_batch_id AND b.voided_at IS NULL
      WHERE i.sample_id = s.id AND i.voided_at IS NULL
      LIMIT 1
    ) cost_item ON true
    LEFT JOIN sample_cost_batches cost_batch ON cost_batch.id = cost_item.cost_batch_id
    WHERE (s.id::text = ${id} OR lower(s.code) = ${id.toLowerCase()}
      OR EXISTS (SELECT 1 FROM sample_code_aliases sca WHERE sca.sample_id=s.id AND lower(sca.alias)=${id.toLowerCase()})) AND s.archived = false
    LIMIT 1
  `;
  return rows[0] || null;
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await requireUser("samples:view");
    const { id } = await context.params;
    const sample = await findSample(id);
    if (!sample) return Response.json({ ok: false, message: "样品不存在" }, { status: 404 });
    const sql = getDb();
    const movements = await sql`
      SELECT m.id, m.from_status, m.to_status, m.remark, m.created_at,
             fd.name AS from_department_name, fl.name AS from_location_name,
             td.name AS to_department_name, tl.name AS to_location_name,
             u.name AS operator_name
      FROM sample_movements m
      LEFT JOIN departments fd ON fd.id = m.from_department_id
      LEFT JOIN locations fl ON fl.id = m.from_location_id
      LEFT JOIN departments td ON td.id = m.to_department_id
      LEFT JOIN locations tl ON tl.id = m.to_location_id
      LEFT JOIN users u ON u.id = m.operator_id
      WHERE m.sample_id = ${sample.id} ORDER BY m.created_at DESC
    `;
    const barcodeImage = await bwipjs.toBuffer({
      bcid: "code128",
      text: sample.code,
      scale: 3,
      height: 14,
      includetext: true,
      textxalign: "center",
      textsize: 10,
      paddingwidth: 10,
      paddingheight: 8,
      backgroundcolor: "FFFFFF",
      barcolor: "183E35",
      textcolor: "183E35",
    });
    const barcode = `data:image/png;base64,${barcodeImage.toString("base64")}`;
    return ok({ sample, movements, barcode });
  } catch (error) {
    return apiError(error);
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser("samples:move");
    const { id } = await context.params;
    const input = schema.parse(await readJson(request));
    if (input.status === "active" && !input.departmentId) {
      return Response.json({ ok: false, message: "在用/在库样品必须选择所在部门" }, { status: 400 });
    }
    const sample = await findSample(id);
    if (!sample) return Response.json({ ok: false, message: "样品不存在" }, { status: 404 });
    const sql = getDb();
    if (input.status === "returned" && sample.status !== "returned" && sample.costBatchId) {
      return Response.json({ ok: false, message: "付费样品请在“采样成本”页面登记退样和预计退款" }, { status: 409 });
    }
    if (input.locationId) {
      const location = await sql`SELECT id FROM locations WHERE id = ${input.locationId} AND department_id = ${input.departmentId || null} AND active = true`;
      if (location.length === 0) return Response.json({ ok: false, message: "具体位置不属于所选部门" }, { status: 400 });
    }
    const departmentId = input.status === "active" ? input.departmentId || null : null;
    const locationId = input.status === "active" ? input.locationId || null : null;
    await sql.begin(async (tx) => {
      await tx`
        UPDATE samples SET status = ${input.status}, current_department_id = ${departmentId},
          current_location_id = ${locationId}, note = coalesce(${input.note || null}, note), spec = coalesce(${input.spec || null}, spec), updated_at = now()
        WHERE id = ${sample.id}
      `;
      await tx`
        INSERT INTO sample_movements (
          sample_id, from_status, from_department_id, from_location_id,
          to_status, to_department_id, to_location_id, operator_id, remark
        ) VALUES (${sample.id}, ${sample.status}, ${sample.currentDepartmentId}, ${sample.currentLocationId},
                  ${input.status}, ${departmentId}, ${locationId}, ${user.id}, ${input.remark || null})
      `;
    });
    await writeAudit(user, "sample.move", "sample", sample.id, `样品 ${sample.code} 更新为“${statusLabel(input.status)}”`, { before: sample, after: input }, requestIp(request));
    return ok({ id: sample.id });
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser("samples:archive");
    const { id } = await context.params;
    const sample = await findSample(id);
    if (!sample) return Response.json({ ok: false, message: "样品不存在" }, { status: 404 });
    let reason: string | null = null;
    try {
      const body = await readJson(request).catch(() => ({})) as Record<string, unknown>;
      if (typeof body?.reason === "string" && body.reason.trim()) reason = body.reason.trim();
    } catch { /* no body */ }
    if (!reason) {
      if (sample.status === "active") return Response.json({ ok: false, message: "请先将样品处理为结束状态，再归档" }, { status: 409 });
    }
    const sql = getDb();
    await sql`UPDATE samples SET archived = true, archived_with_product = false, updated_at = now() WHERE id = ${sample.id}`;
    const summary = reason ? `删除样品 ${sample.code}，原因：${reason}` : `归档样品 ${sample.code}`;
    await writeAudit(user, reason ? "sample.delete" : "sample.archive", "sample", sample.id, summary, undefined, requestIp(request));
    return ok({ archived: true });
  } catch (error) {
    return apiError(error);
  }
}
