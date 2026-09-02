import { z } from "zod";
import { apiError, created, ok, requestIp } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { productLinkSchema } from "@/lib/product-link";
import { beijingDate, isProductSkuForDate, nextProductSampleCode, nextProductSku, ProductSkuConflictError } from "@/lib/sku";
import { productSearchConditions } from "@/lib/search";
import { syncProductImageQueue, urlHash } from "@/lib/image-matching";
import { imageUrlSchema } from "@/lib/image-url";
import { COMMISSION_INPUT_PATTERN, normalizeCommission } from "@/lib/commission";
import { setCurrentProductApiId } from "@/lib/product-api-ids";
import { mergeWindowRegistrationCooperation } from "@/lib/window-registration";
import { SAMPLE_STATUSES } from "@/lib/constants";
import { createSamplingCostBatch } from "@/lib/sample-cost-db";
import { arrivalCostSchema, readPayloadAndProofs, removeSavedProofs, requireProofFiles, saveProofFiles } from "@/lib/sample-costs";

const optionalText = z.string().trim().max(1000).optional().nullable();
const commissionSchema = z.string().trim().max(30).refine(
  (value) => value === "" || COMMISSION_INPUT_PATTERN.test(value),
  "佣金只能填写数字或数字加百分号",
).optional().nullable().transform(normalizeCommission);
const productSchema = z.object({
  name: z.string().trim().min(1, "请填写商品名称").max(200),
  departmentIds: z.array(z.string().uuid()).min(1, "至少选择一个选品部门"),
  businessContactId: z.string().uuid().optional().nullable(), storeName: optionalText,
  price: z.coerce.number().min(0).max(99999999).optional().nullable(), productUrl: productLinkSchema,
  commission: commissionSchema, storeRating: z.coerce.number().min(0).max(5).optional().nullable(),
  supplyChain: optionalText, cooperationMechanism: optionalText,
  categoryId: z.string().uuid().optional().nullable(), tagIds: z.array(z.string().uuid()).default([]),
  imageUrls: z.array(imageUrlSchema).min(1, "请先填写至少一张商品图片").max(100), notes: optionalText,
  specs: z.array(z.object({
    spec: z.string().trim().max(100).optional().nullable(),
    quantity: z.coerce.number().int().min(1, "每行数量至少为 1").max(500),
  })).max(100).default([]),
  arrivedAt: z.string().date("请选择到样日期").optional().nullable(),
  initialDepartmentId: z.string().uuid().optional().nullable(), initialLocationId: z.string().uuid().optional().nullable(),
  matchRunId: z.string().uuid(), matchDecision: z.enum(["matched", "new", "failed_continue"]),
  matchedProductId: z.string().uuid().optional().nullable(),
  submissionMode: z.enum(["add_samples", "update_only"]).default("add_samples"),
  windowProductId: z.string().uuid().optional().nullable(),
  apiProductId: z.string().trim().max(100).optional().nullable(),
  requestedSku: z.string().trim().max(8).optional().nullable(),
  samplingCost: arrivalCostSchema.default({ costType: "free" }),
}).superRefine((input, context) => {
  if (input.matchDecision === "matched" && !input.matchedProductId) context.addIssue({ code: "custom", path: ["matchedProductId"], message: "请选择确认的同款商品" });
  if (input.submissionMode === "add_samples" && !input.specs.length) context.addIssue({ code: "custom", path: ["specs"], message: "请至少添加一行规格与数量" });
  if (input.submissionMode === "add_samples" && !input.arrivedAt) context.addIssue({ code: "custom", path: ["arrivedAt"], message: "请选择到样日期" });
  if (input.submissionMode === "add_samples" && !input.initialDepartmentId) context.addIssue({ code: "custom", path: ["initialDepartmentId"], message: "请选择初始所在部门" });
  if (input.submissionMode === "update_only" && input.samplingCost.costType === "paid") context.addIssue({ code: "custom", path: ["samplingCost"], message: "仅更新商品资料时不能登记采样成本" });
});

function nullable(value: string | null | undefined): string | null { return value === "" || value === undefined ? null : value; }

export async function GET(request: Request) {
  try {
    await requireUser("products:view"); const sql = getDb(); const url = new URL(request.url);
    const search = (url.searchParams.get("search") || "").trim();
    const searchFrag = productSearchConditions(sql, search);
    const archived = url.searchParams.get("view") === "archived";
    const departmentId = url.searchParams.get("departmentId") || null; const categoryId = url.searchParams.get("categoryId") || null;
    const storageDepartmentId = url.searchParams.get("storageDepartmentId") || null;
    const requestedStatus = url.searchParams.get("status") || "";
    const status = SAMPLE_STATUSES.some((item) => item.value === requestedStatus) ? requestedStatus : null;
    const selectedPrices = Array.from(new Set(url.searchParams.getAll("price").filter((value) => /^\d+(?:\.\d{1,2})?$/.test(value)))).slice(0, 10000);
    const priceOrder = url.searchParams.get("priceOrder");
    const page = Math.max(1, Number(url.searchParams.get("page") || 1)); const pageSize = Math.min(100, Math.max(10, Number(url.searchParams.get("pageSize") || 20))); const offset = (page - 1) * pageSize;
    const priceFilter = selectedPrices.length ? sql`AND p.price = ANY(${selectedPrices}::numeric[])` : sql``;
    const storageDepartmentFilter = storageDepartmentId ? sql`AND EXISTS (SELECT 1 FROM samples sdept WHERE sdept.product_id = p.id AND (p.archived = true OR sdept.archived = false) AND sdept.current_department_id = ${storageDepartmentId}::uuid)` : sql``;
    const statusFilter = status ? sql`AND EXISTS (SELECT 1 FROM samples sstatus WHERE sstatus.product_id = p.id AND (p.archived = true OR sstatus.archived = false) AND sstatus.status = ${status})` : sql``;
    const orderBy = priceOrder === "asc" ? sql`p.price ASC NULLS LAST, p.created_at DESC` : priceOrder === "desc" ? sql`p.price DESC NULLS LAST, p.created_at DESC` : sql`p.created_at DESC`;
    const rows = await sql`
       SELECT p.id, p.sku, p.name, p.store_name, p.price, p.product_url, p.commission, p.store_rating, p.supply_chain, p.archived,
              p.cooperation_mechanism, p.notes, p.image_urls, p.created_at, p.updated_at,
             c.name AS category_name, u.name AS business_contact_name, count(DISTINCT s.id)::int AS sample_count,
             count(DISTINCT s.id) FILTER (WHERE s.status = 'active')::int AS active_count,
             string_agg(DISTINCT d.name, '、') AS selected_departments, string_agg(DISTINCT t.name, '、') AS tags,
             (SELECT li.id FROM link_issues li WHERE li.product_id = p.id AND li.status = 'pending' LIMIT 1) AS pending_issue_id,
             (SELECT li.id FROM link_issues li WHERE li.product_id = p.id AND li.status IN ('replaced', 'no_change', 'unresolved')
              ORDER BY li.resolved_at DESC NULLS LAST, li.created_at DESC LIMIT 1) AS latest_resolved_issue_id,
             (SELECT li.resolved_at FROM link_issues li WHERE li.product_id = p.id AND li.status IN ('replaced', 'no_change', 'unresolved')
              ORDER BY li.resolved_at DESC NULLS LAST, li.created_at DESC LIMIT 1) AS latest_resolved_at
      FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN users u ON u.id = p.business_contact_id
      LEFT JOIN samples s ON s.product_id = p.id AND (p.archived = true OR s.archived = false) LEFT JOIN product_departments pd ON pd.product_id = p.id
      LEFT JOIN departments d ON d.id = pd.department_id LEFT JOIN product_tags pt ON pt.product_id = p.id LEFT JOIN tags t ON t.id = pt.tag_id
       WHERE p.archived = ${archived} AND ${searchFrag}
         AND (${departmentId}::uuid IS NULL OR pd.department_id = ${departmentId}) AND (${categoryId}::uuid IS NULL OR p.category_id = ${categoryId})
         ${priceFilter} ${storageDepartmentFilter} ${statusFilter}
       GROUP BY p.id, c.name, u.name ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${offset}`;
    const [countRow] = await sql`SELECT count(DISTINCT p.id)::int AS total FROM products p LEFT JOIN product_departments pd ON pd.product_id = p.id
      WHERE p.archived = ${archived} AND ${searchFrag}
      AND (${departmentId}::uuid IS NULL OR pd.department_id = ${departmentId}) AND (${categoryId}::uuid IS NULL OR p.category_id = ${categoryId})
      ${priceFilter} ${storageDepartmentFilter} ${statusFilter}`;
    const priceOptions = await sql`
      SELECT p.price::text AS price, count(DISTINCT p.id)::int AS count
      FROM products p
      LEFT JOIN product_departments pd ON pd.product_id = p.id
      WHERE p.archived = ${archived} AND p.price IS NOT NULL
        AND ${searchFrag}
        AND (${departmentId}::uuid IS NULL OR pd.department_id = ${departmentId}) AND (${categoryId}::uuid IS NULL OR p.category_id = ${categoryId})
        ${storageDepartmentFilter} ${statusFilter}
      GROUP BY p.price ORDER BY p.price ASC`;
    return ok({ rows, total: countRow.total, page, pageSize, priceOptions });
  } catch (error) { return apiError(error); }
}

export async function POST(request: Request) {
  let savedProofs: Awaited<ReturnType<typeof saveProofFiles>> = [];
  try {
    const user = await requireUser("products:create");
    const submitted = await readPayloadAndProofs<unknown>(request);
    const input = productSchema.parse(submitted.payload);
    requireProofFiles(submitted.files, input.samplingCost.costType === "paid");
    const sql = getDb();
    const updateOnly = input.submissionMode === "update_only";
    const arrivedAt = input.arrivedAt || null;
    const initialDepartmentId = input.initialDepartmentId || null;
    const [windowRegistration] = input.windowProductId ? await sql`
      SELECT w.id, coalesce(w.out_product_id, w.product_id) AS product_id,
             w.shop_name, w.selling_price_fen, w.promotion_link, w.service_ratio, w.shop_score
      FROM talent_window_products w
      WHERE w.id = ${input.windowProductId}
    ` : [null];
    if (input.windowProductId && !windowRegistration) return Response.json({ ok: false, message: "橱窗商品已不存在，请返回橱窗重新登记" }, { status: 404 });
    const registrationApiProductId = windowRegistration?.productId || input.apiProductId;
    const cooperation = mergeWindowRegistrationCooperation(windowRegistration, {
      storeName: nullable(input.storeName),
      price: input.price ?? null,
      productUrl: nullable(input.productUrl),
      commission: nullable(input.commission),
      storeRating: input.storeRating ?? null,
      supplyChain: nullable(input.supplyChain),
      cooperationMechanism: nullable(input.cooperationMechanism),
    });
    const [location] = !updateOnly && input.initialLocationId ? await sql`SELECT id FROM locations WHERE id = ${input.initialLocationId} AND department_id = ${initialDepartmentId} AND active = true` : [null];
    if (!updateOnly && input.initialLocationId && !location) return Response.json({ ok: false, message: "初始存放位置不属于所选部门" }, { status: 400 });
    const [run] = await sql`SELECT * FROM image_match_runs WHERE id = ${input.matchRunId} AND user_id = ${user.id}`;
    const [apiMatchedProduct] = registrationApiProductId ? await sql`
      SELECT p.id, p.sku
      FROM product_api_ids pai JOIN products p ON p.id = pai.product_id
      WHERE pai.is_current = true
        AND pai.value = ${registrationApiProductId}
      LIMIT 1
    ` : [null];
    const effectiveMatchDecision = apiMatchedProduct ? "matched" : input.matchDecision;
    const effectiveMatchedProductId = apiMatchedProduct ? String(apiMatchedProduct.id) : input.matchedProductId;
    const requestedSku = effectiveMatchDecision === "matched" ? null : nullable(input.requestedSku);
    if (requestedSku && !isProductSkuForDate(requestedSku, beijingDate())) {
      return Response.json({ ok: false, message: "商品货号必须使用当前年月加四位序号，后四位范围为 0001–9999" }, { status: 400 });
    }
    if (updateOnly && effectiveMatchDecision !== "matched") return Response.json({ ok: false, message: "仅更新信息前必须先人工确认同款商品" }, { status: 409 });
    if (!run || (effectiveMatchDecision !== "matched" && !input.imageUrls.some((imageUrl) => urlHash(imageUrl) === run.imageUrlHash))) return Response.json({ ok: false, message: "图片识别结果已失效，请重新识别" }, { status: 409 });
    if (effectiveMatchDecision === "failed_continue" && run.status !== "failed") return Response.json({ ok: false, message: "识别状态与登记方式不一致" }, { status: 409 });
    if (!apiMatchedProduct && input.matchDecision === "matched" && !run.candidates?.some((candidate: { id?: string }) => String(candidate.id) === input.matchedProductId)) return Response.json({ ok: false, message: "确认的同款商品不在识别结果中" }, { status: 409 });

    savedProofs = await saveProofFiles(submitted.files);
    const result = await sql.begin(async (tx) => {
      let product; let previousProductData: unknown = null; let mergedProductVersion: number | null = null;
      if (effectiveMatchDecision === "matched") {
        const matchedProductId = effectiveMatchedProductId as string;
        const rows = await tx`SELECT * FROM products WHERE id = ${matchedProductId} FOR UPDATE`; product = rows[0];
        if (!product) throw new Error("确认的同款商品已不存在");
        const wasArchived = Boolean(product.archived);
        const previousDepartments = await tx`SELECT department_id FROM product_departments WHERE product_id = ${product.id}`;
        const previousTags = await tx`SELECT tag_id FROM product_tags WHERE product_id = ${product.id}`;
        previousProductData = { product, departmentIds: previousDepartments.map((row) => row.departmentId), tagIds: previousTags.map((row) => row.tagId) };
        const previousProductUrl = String(product.productUrl || "");
        const nextProductUrl = cooperation.productUrl || "";
        if (previousProductUrl && previousProductUrl !== nextProductUrl) {
          await tx`
            INSERT INTO product_link_history(product_id, url, replaced_by_url, source, changed_by)
            VALUES(${product.id}, ${previousProductUrl}, ${nextProductUrl || null}, ${updateOnly ? "product_edit" : "intake_merge"}, ${user.id})
          `;
        }
        const mergedImages = Array.from(new Set([...(Array.isArray(product.imageUrls) ? product.imageUrls : []), ...input.imageUrls]));
        const updated = await tx`UPDATE products SET name=${input.name}, business_contact_id=${input.businessContactId || null}, store_name=${cooperation.storeName},
          price=${cooperation.price}, product_url=${cooperation.productUrl}, commission=${cooperation.commission}, store_rating=${cooperation.storeRating},
          supply_chain=${cooperation.supplyChain}, cooperation_mechanism=${cooperation.cooperationMechanism}, category_id=${input.categoryId || null},
          image_urls=${tx.json(mergedImages)}, notes=${nullable(input.notes)}, archived=false, version=version+1, updated_at=now() WHERE id=${product.id} RETURNING *`;
        product = updated[0]; mergedProductVersion = Number(product.version);
        if (wasArchived) await tx`UPDATE samples SET archived=false, archived_with_product=false, updated_at=now() WHERE product_id=${product.id} AND archived_with_product=true`;
      } else {
        const sku = requestedSku || await nextProductSku(tx);
        if (requestedSku) {
          const existingSku = await tx`SELECT 1 FROM products WHERE lower(sku) = lower(${requestedSku}) LIMIT 1`;
          if (existingSku.length) throw new ProductSkuConflictError();
        }
        const inserted = await tx`INSERT INTO products(sku,name,business_contact_id,store_name,price,product_url,commission,store_rating,supply_chain,cooperation_mechanism,category_id,image_urls,notes,created_by)
          VALUES(${sku},${input.name},${input.businessContactId || null},${cooperation.storeName},${cooperation.price},${cooperation.productUrl},${cooperation.commission},${cooperation.storeRating},${cooperation.supplyChain},${cooperation.cooperationMechanism},${input.categoryId || null},${tx.json(input.imageUrls)},${nullable(input.notes)},${user.id}) RETURNING *`;
        product = inserted[0];
      }
      await setCurrentProductApiId(tx, String(product.id), registrationApiProductId);
      if (input.windowProductId) await tx`
        UPDATE talent_window_products
        SET promotion_confirmed = promotion_link IS NOT NULL,
            promotion_status = CASE WHEN promotion_link IS NOT NULL THEN 'confirmed' ELSE 'pending' END,
            promotion_error = CASE WHEN promotion_link IS NOT NULL THEN null ELSE promotion_error END
        WHERE id = ${input.windowProductId}
      `;
      await tx`DELETE FROM product_departments WHERE product_id = ${product.id}`;
      for (const departmentId of input.departmentIds) await tx`INSERT INTO product_departments(product_id,department_id) VALUES(${product.id},${departmentId})`;
      await tx`DELETE FROM product_tags WHERE product_id = ${product.id}`;
      for (const tagId of input.tagIds) await tx`INSERT INTO product_tags(product_id,tag_id) VALUES(${product.id},${tagId})`;
      const codes: string[] = []; const sampleIds: string[] = [];
      if (!updateOnly) {
        for (const specRow of input.specs) {
          for (let index = 0; index < specRow.quantity; index += 1) {
            const code = await nextProductSampleCode(tx, String(product.id), String(product.sku));
            const [sample] = await tx`INSERT INTO samples(code,product_id,arrived_at,status,current_department_id,current_location_id,spec,created_by)
              VALUES(${code},${product.id},${arrivedAt},'active',${initialDepartmentId},${input.initialLocationId || null},${specRow.spec || null},${user.id}) RETURNING id`;
            await tx`INSERT INTO sample_movements(sample_id,to_status,to_department_id,to_location_id,operator_id,remark)
              VALUES(${sample.id},'active',${initialDepartmentId},${input.initialLocationId || null},${user.id},${effectiveMatchDecision === "matched" ? "同款再次到样登记" : "样品到货登记"})`;
            codes.push(code); sampleIds.push(String(sample.id));
          }
        }
      }
      if (effectiveMatchDecision === "matched" && !updateOnly) await tx`INSERT INTO product_intake_batches(product_id,match_run_id,user_id,sample_ids,submitted_data,previous_product_data,merged_product_version)
        VALUES(${product.id},${input.matchRunId},${user.id},${tx.json(sampleIds)},${tx.json(input)},${tx.json(previousProductData as never)},${mergedProductVersion})`;
      const costBatchId = input.samplingCost.costType === "paid" && !updateOnly
        ? await createSamplingCostBatch(tx, input.samplingCost.details, String(product.id), sampleIds, user.id, savedProofs)
        : null;
      await tx`UPDATE image_match_runs SET selected_product_id=${effectiveMatchedProductId || null}, decision=${effectiveMatchDecision}, decided_at=now() WHERE id=${input.matchRunId}`;
      await syncProductImageQueue(String(product.id), product.imageUrls as string[], tx);
      return { id: String(product.id), sku: String(product.sku), name: String(product.name), codes, imageUrls: product.imageUrls as string[], matched: effectiveMatchDecision === "matched", updatedOnly: updateOnly, costBatchId };
    });
    savedProofs = [];
    const { matchRunId: _matchRunId, matchDecision: _matchDecision, matchedProductId: _matchedProductId, ...auditInput } = input;
    void _matchRunId; void _matchDecision; void _matchedProductId;
    await writeAudit(user, result.updatedOnly ? "product.match_update" : result.matched ? "product.match_merge" : "product.create", "product", result.id, result.updatedOnly ? `确认同款 ${result.sku}，仅更新商品信息，未新增样品` : result.matched ? `确认同款 ${result.sku}，追加 ${result.codes.length} 件样品` : `登记新商品 ${result.sku}，到样 ${result.codes.length} 件`, auditInput, requestIp(request));
    return result.updatedOnly ? ok(result) : created(result);
  } catch (error) { await removeSavedProofs(savedProofs); return apiError(error); }
}
