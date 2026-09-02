import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { apiError, ok, requestIp } from "@/lib/api";
import { requireUser, validateCsrf } from "@/lib/auth";
import { writeAudit } from "@/lib/audit";

function safePath(name: string) {
  if (!/^(?:huzhanggui|siyuan)-\d{8}-\d{6}\.dump$|^huzhanggui-full-\d{8}-\d{6}\.tar\.gz$/.test(name)) throw new Error("备份文件名不正确");
  const root = process.env.NODE_ENV === "production" ? "/backups" : path.join(process.cwd(), ".local-backups");
  return path.join(root, name);
}

export async function GET(request: Request, context: { params: Promise<{ name: string }> }) {
  try {
    const user = await requireUser("backups:manage"); const { name } = await context.params; const filePath = safePath(name); const stat = await fs.stat(filePath);
    await writeAudit(user, "backup.download", "backup", name, `下载${name.endsWith(".tar.gz") ? "完整" : "数据库"}备份 ${name}`, undefined, requestIp(request));
    const stream = Readable.toWeb(createReadStream(filePath)) as ReadableStream;
    return new Response(stream, { headers: { "content-type": name.endsWith(".tar.gz") ? "application/gzip" : "application/octet-stream", "content-length": String(stat.size), "content-disposition": `attachment; filename="${name}"` } });
  } catch (error) { return apiError(error); }
}

export async function DELETE(request: Request, context: { params: Promise<{ name: string }> }) {
  try {
    await validateCsrf(request);
    const user = await requireUser("backups:manage"); const { name } = await context.params; await fs.unlink(safePath(name));
    await writeAudit(user, "backup.delete", "backup", name, `删除${name.endsWith(".tar.gz") ? "完整" : "数据库"}备份 ${name}`, undefined, requestIp(request)); return ok({ deleted: true });
  } catch (error) { return apiError(error); }
}
