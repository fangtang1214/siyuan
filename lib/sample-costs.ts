import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { z, ZodError } from "zod";
import { readJson } from "./api";
import { SAMPLE_COST_CHANNELS } from "./sample-cost-values";

const channelValues = SAMPLE_COST_CHANNELS.map((item) => item.value) as [
  (typeof SAMPLE_COST_CHANNELS)[number]["value"],
  ...(typeof SAMPLE_COST_CHANNELS)[number]["value"][],
];
const money = z.coerce.number().min(0, "金额不能小于 0").max(99_999_999, "金额过大");
const optionalText = (max: number) => z.string().trim().max(max).optional().nullable();

export const paidSamplingSchema = z.object({
  sampledAt: z.string().date("请选择采样下单日期"),
  channel: z.enum(channelValues),
  customChannel: optionalText(100),
  orderNo: optionalText(120),
  sampleAmount: money,
  purchaseShipping: money,
  note: optionalText(500),
}).superRefine((value, context) => {
  if (value.sampleAmount + value.purchaseShipping <= 0) {
    context.addIssue({ code: "custom", path: ["sampleAmount"], message: "付费采样必须填写样品金额或采购运费" });
  }
  if (value.channel === "other" && !value.customChannel) {
    context.addIssue({ code: "custom", path: ["customChannel"], message: "请填写其他采样渠道" });
  }
});

export const sampleCostBatchUpdateSchema = z.object({
  sampledAt: z.string().date("请选择采样下单日期"),
  channel: z.enum(channelValues),
  customChannel: optionalText(100),
  orderNo: optionalText(120),
  purchaseShipping: money,
  note: optionalText(500),
}).superRefine((value, context) => {
  if (value.channel === "other" && !value.customChannel) {
    context.addIssue({ code: "custom", path: ["customChannel"], message: "请填写其他采样渠道" });
  }
});

export const arrivalCostSchema = z.discriminatedUnion("costType", [
  z.object({ costType: z.literal("free") }),
  z.object({ costType: z.literal("paid"), details: paidSamplingSchema }),
]);

export const returnRecordSchema = z.object({
  productId: z.string().uuid(),
  costBatchId: z.string().uuid().optional().nullable(),
  sampleIds: z.array(z.string().uuid()).min(1, "请选择至少一件退样实物").max(500),
  returnedAt: z.string().date("请选择退样日期"),
  returnShipping: money,
  expectedRefund: money,
  noRefund: z.boolean().default(false),
  note: optionalText(500),
}).superRefine((value, context) => {
  if (value.noRefund && value.expectedRefund !== 0) {
    context.addIssue({ code: "custom", path: ["expectedRefund"], message: "无需退款时预计退款金额必须为 0" });
  }
  if (!value.noRefund && value.expectedRefund <= 0) {
    context.addIssue({ code: "custom", path: ["expectedRefund"], message: "请填写预计退款金额，或选择无需退款" });
  }
});

export const refundRecordSchema = z.object({
  receivedAt: z.string().date("请选择到账日期"),
  refundAmount: money,
  shippingCompensation: money,
  note: optionalText(500),
}).superRefine((value, context) => {
  if (value.refundAmount + value.shippingCompensation <= 0) {
    context.addIssue({ code: "custom", path: ["refundAmount"], message: "请填写退款金额或运费补偿" });
  }
});

export const voidRecordSchema = z.object({
  reason: z.string().trim().min(1, "请填写作废原因").max(500),
});

export type PaidSamplingInput = z.infer<typeof paidSamplingSchema>;
export type ReturnRecordInput = z.infer<typeof returnRecordSchema>;
export type RefundRecordInput = z.infer<typeof refundRecordSchema>;

export type SavedProof = {
  storagePath: string;
  thumbnailPath: string;
  originalName: string;
  mimeType: "image/webp";
  sizeBytes: number;
  width: number;
  height: number;
};

const MAX_PROOF_COUNT = 5;
const MAX_PROOF_BYTES = 10 * 1024 * 1024;

export function proofRoot() {
  return process.env.NODE_ENV === "production" ? "/proofs" : path.join(process.cwd(), ".local-proofs");
}

export async function readPayloadAndProofs<T>(request: Request): Promise<{ payload: T; files: File[] }> {
  if (!request.headers.get("content-type")?.includes("multipart/form-data")) {
    return { payload: await readJson<T>(request), files: [] };
  }
  const form = await request.formData();
  const raw = form.get("payload");
  if (typeof raw !== "string") {
    throw new ZodError([{ code: "custom", path: [], message: "请求内容格式不正确" }]);
  }
  let payload: T;
  try {
    payload = JSON.parse(raw) as T;
  } catch {
    throw new ZodError([{ code: "custom", path: [], message: "请求内容格式不正确" }]);
  }
  const files = form.getAll("proofs").filter((item): item is File => item instanceof File && item.size > 0);
  if (files.length > MAX_PROOF_COUNT) {
    throw new ZodError([{ code: "custom", path: ["proofs"], message: "每笔记录最多上传 5 张凭证" }]);
  }
  return { payload, files };
}

export function requireProofFiles(files: File[], required: boolean) {
  if (required && files.length === 0) {
    throw new ZodError([{ code: "custom", path: ["proofs"], message: "有实际支出或到账时必须上传至少一张凭证" }]);
  }
}

export async function saveProofFiles(files: File[]): Promise<SavedProof[]> {
  if (!files.length) return [];
  const now = new Date();
  const directory = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const absoluteDirectory = path.join(proofRoot(), directory);
  await fs.mkdir(absoluteDirectory, { recursive: true });
  const saved: SavedProof[] = [];
  try {
    for (const file of files) {
      if (file.size > MAX_PROOF_BYTES) {
        throw new ZodError([{ code: "custom", path: ["proofs"], message: `${file.name} 超过 10MB，请压缩后重试` }]);
      }
      if (!file.type.startsWith("image/")) {
        throw new ZodError([{ code: "custom", path: ["proofs"], message: `${file.name} 不是有效图片` }]);
      }
      const input = Buffer.from(await file.arrayBuffer());
      const id = randomUUID();
      const storagePath = `${directory}/${id}.webp`;
      const thumbnailPath = `${directory}/${id}-thumb.webp`;
      const full = await sharp(input, { failOn: "error", limitInputPixels: 40_000_000 })
        .rotate()
        .resize({ width: 2560, height: 2560, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 85, effort: 4 })
        .toBuffer({ resolveWithObject: true });
      const thumbnail = await sharp(input, { failOn: "error", limitInputPixels: 40_000_000 })
        .rotate()
        .resize({ width: 420, height: 420, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 72, effort: 3 })
        .toBuffer();
      try {
        await Promise.all([
          fs.writeFile(path.join(proofRoot(), storagePath), full.data, { flag: "wx" }),
          fs.writeFile(path.join(proofRoot(), thumbnailPath), thumbnail, { flag: "wx" }),
        ]);
      } catch (error) {
        await Promise.all([storagePath, thumbnailPath].map((relativePath) => fs.unlink(path.join(proofRoot(), relativePath)).catch(() => undefined)));
        throw error;
      }
      saved.push({
        storagePath,
        thumbnailPath,
        originalName: path.basename(file.name).slice(0, 255) || "凭证图片",
        mimeType: "image/webp",
        sizeBytes: full.data.length,
        width: full.info.width,
        height: full.info.height,
      });
    }
    return saved;
  } catch (error) {
    await removeSavedProofs(saved);
    throw error;
  }
}

export async function removeSavedProofs(proofs: SavedProof[]) {
  await Promise.all(proofs.flatMap((proof) => [proof.storagePath, proof.thumbnailPath].map(async (relativePath) => {
    await fs.unlink(path.join(proofRoot(), relativePath)).catch(() => undefined);
  })));
}

export function safeProofPath(relativePath: string) {
  const root = path.resolve(proofRoot());
  const target = path.resolve(root, relativePath);
  if (!target.startsWith(`${root}${path.sep}`)) throw new Error("凭证路径不正确");
  return target;
}
