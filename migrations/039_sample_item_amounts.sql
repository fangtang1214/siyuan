ALTER TABLE sample_cost_items
  ADD COLUMN sample_amount numeric(12,2);

WITH allocated AS (
  SELECT i.cost_batch_id, i.sample_id,
         row_number() OVER (PARTITION BY i.cost_batch_id ORDER BY i.created_at, i.sample_id) AS item_number,
         count(*) OVER (PARTITION BY i.cost_batch_id) AS item_count,
         round(b.sample_amount * 100)::bigint AS total_cents
  FROM sample_cost_items i
  JOIN sample_cost_batches b ON b.id = i.cost_batch_id
), amounts AS (
  SELECT cost_batch_id, sample_id,
         CASE
           WHEN item_number = item_count
             THEN total_cents - floor(total_cents::numeric / item_count)::bigint * (item_count - 1)
           ELSE floor(total_cents::numeric / item_count)::bigint
         END AS item_cents
  FROM allocated
)
UPDATE sample_cost_items item
SET sample_amount = amounts.item_cents::numeric / 100
FROM amounts
WHERE item.cost_batch_id = amounts.cost_batch_id
  AND item.sample_id = amounts.sample_id;

ALTER TABLE sample_cost_items
  ALTER COLUMN sample_amount SET DEFAULT 0,
  ALTER COLUMN sample_amount SET NOT NULL,
  ADD CONSTRAINT sample_cost_items_sample_amount_nonnegative CHECK (sample_amount >= 0);

COMMENT ON COLUMN sample_cost_items.sample_amount IS '单件样品金额；历史批次首次迁移时平均分摊，尾差计入最后一件';
