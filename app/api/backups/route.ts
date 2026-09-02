import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { apiError, created, ok, requestIp } from "@/lib/api";
import { requireUser, validateCsrf } from "@/lib/auth";
import { writeAudit } from "@/lib/audit";
import { proofRoot } from "@/lib/sample-costs";

function runCommand(command: string, args: string[], timeout = 10 * 60 * 1000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"], timeout });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("close", (code) => { if (code === 0) resolve(); else reject(new Error(stderr.trim() || `${command} 异常退出 (code ${code})`)); });
    child.on("error", (err) => reject(err));
  });
}
const runPgDump = (args: string[]) => runCommand("pg_dump", args);
const BACKUP_DIR = process.env.NODE_ENV === "production" ? "/backups" : path.join(process.cwd(), ".local-backups");
const BACKUP_FILE_PATTERN = /^(?:huzhanggui|siyuan)-\d{8}-\d{6}\.dump$|^huzhanggui-full-\d{8}-\d{6}\.tar\.gz$/;

async function listBackups() {
  await fs.mkdir(BACKUP_DIR, { recursive: true });
  const files = await fs.readdir(BACKUP_DIR, { withFileTypes: true });
  const rows = await Promise.all(files.filter((item) => item.isFile() && BACKUP_FILE_PATTERN.test(item.name)).map(async (item) => {
    const stat = await fs.stat(path.join(BACKUP_DIR, item.name)); return { name: item.name, size: stat.size, createdAt: stat.mtime.toISOString(), kind: item.name.includes("-full-") ? "full" : "database" };
  }));
  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function GET() {
  try { await requireUser("backups:view"); return ok(await listBackups()); }
  catch (error) { return apiError(error); }
}

export async function POST(request: Request) {
  try {
    await validateCsrf(request);
    const user = await requireUser("backups:manage");
    if (!process.env.DATABASE_URL) throw new Error("数据库未配置");
    const full = new URL(request.url).searchParams.get("type") === "full";
    const now = new Date(); const stamp = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(now).reduce<Record<string, string>>((acc, part) => { acc[part.type] = part.value; return acc; }, {});
    const timePart = `${stamp.year}${stamp.month}${stamp.day}-${stamp.hour}${stamp.minute}${stamp.second}`;
    const name = full ? `huzhanggui-full-${timePart}.tar.gz` : `huzhanggui-${timePart}.dump`;
    await fs.mkdir(BACKUP_DIR, { recursive: true });
    if (full) {
      const staging = await fs.mkdtemp(path.join(BACKUP_DIR, ".full-backup-"));
      const archivePath = path.join(BACKUP_DIR, name);
      try {
        const databaseFile = path.join(staging, "database.dump");
        await runPgDump(["--dbname", process.env.DATABASE_URL, "--format=custom", "--compress=9", "--file", databaseFile]);
        const proofs = proofRoot();
        await fs.mkdir(proofs, { recursive: true });
        await fs.writeFile(path.join(staging, "manifest.json"), JSON.stringify({
          format: "huzhanggui-full-backup-v1",
          createdAt: now.toISOString(),
          database: "database.dump",
          proofs: path.basename(proofs),
        }, null, 2));
        await runCommand("tar", ["-czf", archivePath, "-C", staging, "database.dump", "manifest.json", "-C", path.dirname(proofs), path.basename(proofs)]);
      } catch (error) {
        await fs.unlink(archivePath).catch(() => undefined);
        throw error;
      } finally {
        await fs.rm(staging, { recursive: true, force: true });
      }
    } else {
      await runPgDump(["--dbname", process.env.DATABASE_URL, "--format=custom", "--compress=9", "--file", path.join(BACKUP_DIR, name)]);
    }
    await writeAudit(user, "backup.create", "backup", name, full ? `手动创建完整备份 ${name}` : `手动创建数据库备份 ${name}`, { kind: full ? "full" : "database" }, requestIp(request));
    return created({ name });
  } catch (error) { return apiError(error); }
}
