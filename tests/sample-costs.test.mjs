import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import sharp from "sharp";
import { allocateSampleAmounts } from "../lib/sample-cost-db.ts";
import { arrivalCostSchema, refundRecordSchema, removeSavedProofs, returnRecordSchema, safeProofPath, saveProofFiles } from "../lib/sample-costs.ts";

test("采样成本表单区分免费与付费并校验关键金额", () => {
  assert.deepEqual(arrivalCostSchema.parse({ costType: "free" }), { costType: "free" });
  assert.throws(() => arrivalCostSchema.parse({
    costType: "paid",
    details: { sampledAt: "2026-09-02", channel: "taobao", sampleAmount: 0, purchaseShipping: 0 },
  }), /付费采样必须填写/);
  assert.doesNotThrow(() => refundRecordSchema.parse({ receivedAt: "2026-09-03", refundAmount: 50, shippingCompensation: 8 }));
  assert.throws(() => returnRecordSchema.parse({
    productId: "00000000-0000-4000-8000-000000000001",
    sampleIds: ["00000000-0000-4000-8000-000000000002"],
    returnedAt: "2026-09-03", returnShipping: 8, expectedRefund: 50, noRefund: true,
  }), /无需退款时预计退款金额必须为 0/);
  assert.throws(() => safeProofPath("../outside.webp"), /凭证路径不正确/);
});

test("批次样品金额按分精确分摊并将尾差计入最后一件", () => {
  assert.deepEqual(allocateSampleAmounts(100, 3), [33.33, 33.33, 33.34]);
  assert.deepEqual(allocateSampleAmounts(50, 2), [25, 25]);
  assert.deepEqual(allocateSampleAmounts(0, 2), [0, 0]);
  assert.throws(() => allocateSampleAmounts(-1, 2), /不能小于 0/);
});

test("采样凭证压缩为清晰 WebP 并生成小尺寸预览", async () => {
  const source = await sharp({ create: { width: 3000, height: 1800, channels: 3, background: "#f4eee3" } }).png().toBuffer();
  const file = new File([source], "付款截图.png", { type: "image/png" });
  const saved = await saveProofFiles([file]);
  try {
    assert.equal(saved.length, 1);
    assert.equal(saved[0].mimeType, "image/webp");
    assert.equal(saved[0].width, 2560);
    const thumbnail = await sharp(safeProofPath(saved[0].thumbnailPath)).metadata();
    assert.ok((thumbnail.width || 0) <= 420);
    assert.ok((thumbnail.height || 0) <= 420);
  } finally {
    await removeSavedProofs(saved);
  }
});

test("采样成本迁移约束一件样品只能属于一个有效采样批次和一次有效退样", async () => {
  const database = new PGlite();
  await database.exec(`
    CREATE TABLE users(id uuid PRIMARY KEY);
    CREATE TABLE products(id uuid PRIMARY KEY);
    CREATE TABLE samples(id uuid PRIMARY KEY, product_id uuid NOT NULL REFERENCES products(id));
    CREATE TABLE sample_movements(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sample_id uuid REFERENCES samples(id), created_at timestamptz NOT NULL DEFAULT now());
  `);
  const migration = await readFile(new URL("../migrations/038_sample_costs.sql", import.meta.url), "utf8");
  await database.exec(migration);
  const productId = "00000000-0000-4000-8000-000000000001";
  const sampleId = "00000000-0000-4000-8000-000000000002";
  const allocatedSampleIds = [
    "00000000-0000-4000-8000-000000000003",
    "00000000-0000-4000-8000-000000000004",
    "00000000-0000-4000-8000-000000000005",
  ];
  await database.query("INSERT INTO products(id) VALUES($1)", [productId]);
  await database.query("INSERT INTO samples(id, product_id) VALUES($1, $2)", [sampleId, productId]);
  for (const allocatedSampleId of allocatedSampleIds) {
    await database.query("INSERT INTO samples(id, product_id) VALUES($1, $2)", [allocatedSampleId, productId]);
  }
  await assert.rejects(database.query(`
    INSERT INTO sample_cost_batches(product_id, sampled_at, channel, sample_amount, purchase_shipping)
    VALUES($1, '2026-09-02', 'taobao', 0, 0)
  `, [productId]));
  const first = await database.query(`
    INSERT INTO sample_cost_batches(product_id, sampled_at, channel, sample_amount, purchase_shipping)
    VALUES($1, '2026-09-02', 'taobao', 50, 8) RETURNING id
  `, [productId]);
  const second = await database.query(`
    INSERT INTO sample_cost_batches(product_id, sampled_at, channel, sample_amount, purchase_shipping)
    VALUES($1, '2026-09-03', 'pinduoduo', 40, 0) RETURNING id
  `, [productId]);
  await database.query("INSERT INTO sample_cost_items(cost_batch_id, sample_id) VALUES($1, $2)", [first.rows[0].id, sampleId]);
  await assert.rejects(database.query("INSERT INTO sample_cost_items(cost_batch_id, sample_id) VALUES($1, $2)", [second.rows[0].id, sampleId]));
  const returned = await database.query(`
    INSERT INTO sample_return_records(product_id, cost_batch_id, returned_at, return_shipping, expected_refund)
    VALUES($1, $2, '2026-09-04', 8, 50) RETURNING id
  `, [productId, first.rows[0].id]);
  await database.query("INSERT INTO sample_return_items(return_id, sample_id) VALUES($1, $2)", [returned.rows[0].id, sampleId]);
  const anotherReturn = await database.query(`
    INSERT INTO sample_return_records(product_id, cost_batch_id, returned_at, return_shipping, expected_refund)
    VALUES($1, $2, '2026-09-05', 0, 50) RETURNING id
  `, [productId, first.rows[0].id]);
  await assert.rejects(database.query("INSERT INTO sample_return_items(return_id, sample_id) VALUES($1, $2)", [anotherReturn.rows[0].id, sampleId]));
  const allocatedBatch = await database.query(`
    INSERT INTO sample_cost_batches(product_id, sampled_at, channel, sample_amount, purchase_shipping)
    VALUES($1, '2026-09-06', 'taobao', 100, 0) RETURNING id
  `, [productId]);
  for (const allocatedSampleId of allocatedSampleIds) {
    await database.query("INSERT INTO sample_cost_items(cost_batch_id, sample_id) VALUES($1, $2)", [allocatedBatch.rows[0].id, allocatedSampleId]);
  }
  const itemAmountMigration = await readFile(new URL("../migrations/039_sample_item_amounts.sql", import.meta.url), "utf8");
  await database.exec(itemAmountMigration);
  const allocatedItems = await database.query(`
    SELECT sample_id, sample_amount::text AS sample_amount
    FROM sample_cost_items WHERE cost_batch_id = $1 ORDER BY sample_id
  `, [allocatedBatch.rows[0].id]);
  assert.deepEqual(allocatedItems.rows.map((row) => row.sample_amount), ["33.33", "33.33", "33.34"]);
  assert.equal(allocatedItems.rows.reduce((sum, row) => sum + Number(row.sample_amount), 0), 100);
  await database.close();
});
