import fs from "node:fs/promises";
import { apiError } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { safeProofPath } from "@/lib/sample-costs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await requireUser("products:view");
    const { id } = await context.params;
    const sql = getDb();
    const [proof] = await sql`
      SELECT storage_path, thumbnail_path, original_name
      FROM sample_cost_proofs WHERE id = ${id}
    `;
    if (!proof) return Response.json({ ok: false, message: "凭证不存在" }, { status: 404 });
    const thumbnail = new URL(request.url).searchParams.get("thumbnail") === "1";
    const buffer = await fs.readFile(/* turbopackIgnore: true */ safeProofPath(String(thumbnail ? proof.thumbnailPath : proof.storagePath)));
    return new Response(buffer, {
      headers: {
        "content-type": "image/webp",
        "content-length": String(buffer.length),
        "cache-control": "private, max-age=3600",
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(String(proof.originalName))}`,
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    return apiError(error);
  }
}

