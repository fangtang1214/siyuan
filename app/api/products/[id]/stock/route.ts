import { z } from "zod";
import { apiError, created, requestIp } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { nextProductSampleCode } from "@/lib/sku";
import { createSamplingCostBatch } from "@/lib/sample-cost-db";
import { arrivalCostSchema, readPayloadAndProofs, removeSavedProofs, requireProofFiles, saveProofFiles } from "@/lib/sample-costs";

const schema = z.object({
  quantity: z.coerce.number().int().min(1).max(500),
  arrivedAt: z.string().date("请选择到样日期"),
  departmentId: z.string().uuid(),
  locationId: z.string().uuid().optional().nullable(),
  note: z.string().trim().max(500).optional().nullable(),
  spec: z.string().trim().max(100).optional().nullable(),
  samplingCost: arrivalCostSchema.default({ costType: "free" }),
});

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  let savedProofs: Awaited<ReturnType<typeof saveProofFiles>> = [];
  try {
    const user = await requireUser("products:edit");
    const { id } = await context.params;
    const submitted = await readPayloadAndProofs<unknown>(request);
    const input = schema.parse(submitted.payload);
    requireProofFiles(submitted.files, input.samplingCost.costType === "paid");
    const sql = getDb();
    const [product] = await sql`SELECT id, sku, name FROM products WHERE id = ${id} AND archived = false`;
    if (!product) return Response.json({ ok: false, message: "商品不存在" }, { status: 404 });
    if (input.locationId) {
      const location = await sql`SELECT id FROM locations WHERE id = ${input.locationId} AND department_id = ${input.departmentId} AND active = true`;
      if (location.length === 0) return Response.json({ ok: false, message: "存放位置不属于所选部门" }, { status: 400 });
    }
    savedProofs = await saveProofFiles(submitted.files);
    const result = await sql.begin(async (tx) => {
      const values: string[] = [];
      const sampleIds: string[] = [];
      for (let index = 0; index < input.quantity; index += 1) {
        const code = await nextProductSampleCode(tx as never, String(product.id), String(product.sku));
        const [sample] = await tx`
          INSERT INTO samples (code, product_id, arrived_at, status, current_department_id, current_location_id, note, spec, created_by)
          VALUES (${code}, ${id}, ${input.arrivedAt}, 'active', ${input.departmentId}, ${input.locationId || null}, ${input.note || null}, ${input.spec || null}, ${user.id})
          RETURNING id
        `;
        await tx`
          INSERT INTO sample_movements (sample_id, to_status, to_department_id, to_location_id, operator_id, remark)
          VALUES (${sample.id}, 'active', ${input.departmentId}, ${input.locationId || null}, ${user.id}, ${input.note || '追加到样'})
        `;
        values.push(code);
        sampleIds.push(String(sample.id));
      }
      const costBatchId = input.samplingCost.costType === "paid"
        ? await createSamplingCostBatch(tx, input.samplingCost.details, id, sampleIds, user.id, savedProofs)
        : null;
      return { codes: values, costBatchId };
    });
    savedProofs = [];
    await writeAudit(user, "product.add_stock", "product", id, `商品 ${product.sku} 追加到样 ${input.quantity} 件`, input, requestIp(request));
    return created(result);
  } catch (error) {
    await removeSavedProofs(savedProofs);
    return apiError(error);
  }
}
