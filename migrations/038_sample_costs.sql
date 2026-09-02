CREATE TABLE sample_cost_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  sampled_at date NOT NULL,
  channel varchar(30) NOT NULL CHECK (channel IN ('wechat_channels', 'pinduoduo', 'taobao', 'wechat_transfer', 'other')),
  custom_channel varchar(100),
  order_no varchar(120),
  sample_amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (sample_amount >= 0),
  purchase_shipping numeric(12,2) NOT NULL DEFAULT 0 CHECK (purchase_shipping >= 0),
  note varchar(500),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  void_reason varchar(500),
  CHECK (sample_amount + purchase_shipping > 0),
  CHECK ((channel = 'other' AND nullif(btrim(custom_channel), '') IS NOT NULL) OR channel <> 'other')
);
CREATE INDEX sample_cost_batches_product_idx ON sample_cost_batches(product_id, sampled_at DESC);
CREATE INDEX sample_cost_batches_sampled_idx ON sample_cost_batches(sampled_at DESC);
CREATE INDEX sample_cost_batches_channel_idx ON sample_cost_batches(channel);
CREATE INDEX sample_cost_batches_active_idx ON sample_cost_batches(product_id) WHERE voided_at IS NULL;

CREATE TABLE sample_cost_items (
  cost_batch_id uuid NOT NULL REFERENCES sample_cost_batches(id) ON DELETE RESTRICT,
  sample_id uuid NOT NULL REFERENCES samples(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  PRIMARY KEY (cost_batch_id, sample_id)
);
CREATE UNIQUE INDEX sample_cost_items_active_sample_unique ON sample_cost_items(sample_id) WHERE voided_at IS NULL;
CREATE INDEX sample_cost_items_batch_idx ON sample_cost_items(cost_batch_id) WHERE voided_at IS NULL;

CREATE TABLE sample_return_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  cost_batch_id uuid REFERENCES sample_cost_batches(id) ON DELETE RESTRICT,
  returned_at date NOT NULL,
  return_shipping numeric(12,2) NOT NULL DEFAULT 0 CHECK (return_shipping >= 0),
  expected_refund numeric(12,2) NOT NULL DEFAULT 0 CHECK (expected_refund >= 0),
  no_refund boolean NOT NULL DEFAULT false,
  refund_failed boolean NOT NULL DEFAULT false,
  note varchar(500),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  void_reason varchar(500),
  CHECK (NOT no_refund OR expected_refund = 0),
  CHECK (NOT (no_refund AND refund_failed))
);
CREATE INDEX sample_return_records_product_idx ON sample_return_records(product_id, returned_at DESC);
CREATE INDEX sample_return_records_batch_idx ON sample_return_records(cost_batch_id, returned_at DESC);
CREATE INDEX sample_return_records_active_idx ON sample_return_records(product_id) WHERE voided_at IS NULL;

CREATE TABLE sample_return_items (
  return_id uuid NOT NULL REFERENCES sample_return_records(id) ON DELETE RESTRICT,
  sample_id uuid NOT NULL REFERENCES samples(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  PRIMARY KEY (return_id, sample_id)
);
CREATE UNIQUE INDEX sample_return_items_active_sample_unique ON sample_return_items(sample_id) WHERE voided_at IS NULL;
CREATE INDEX sample_return_items_return_idx ON sample_return_items(return_id) WHERE voided_at IS NULL;

CREATE TABLE sample_refund_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  return_id uuid NOT NULL REFERENCES sample_return_records(id) ON DELETE RESTRICT,
  received_at date NOT NULL,
  refund_amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (refund_amount >= 0),
  shipping_compensation numeric(12,2) NOT NULL DEFAULT 0 CHECK (shipping_compensation >= 0),
  note varchar(500),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  void_reason varchar(500),
  CHECK (refund_amount + shipping_compensation > 0)
);
CREATE INDEX sample_refund_records_return_idx ON sample_refund_records(return_id, received_at DESC) WHERE voided_at IS NULL;

CREATE TABLE sample_cost_proofs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cost_batch_id uuid REFERENCES sample_cost_batches(id) ON DELETE RESTRICT,
  return_id uuid REFERENCES sample_return_records(id) ON DELETE RESTRICT,
  refund_id uuid REFERENCES sample_refund_records(id) ON DELETE RESTRICT,
  storage_path varchar(500) NOT NULL UNIQUE,
  thumbnail_path varchar(500) NOT NULL UNIQUE,
  original_name varchar(255) NOT NULL,
  mime_type varchar(100) NOT NULL DEFAULT 'image/webp',
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  width integer NOT NULL CHECK (width > 0),
  height integer NOT NULL CHECK (height > 0),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(cost_batch_id, return_id, refund_id) = 1)
);
CREATE INDEX sample_cost_proofs_batch_idx ON sample_cost_proofs(cost_batch_id);
CREATE INDEX sample_cost_proofs_return_idx ON sample_cost_proofs(return_id);
CREATE INDEX sample_cost_proofs_refund_idx ON sample_cost_proofs(refund_id);

ALTER TABLE sample_movements
  ADD COLUMN sample_return_id uuid REFERENCES sample_return_records(id) ON DELETE SET NULL;
CREATE INDEX sample_movements_return_idx ON sample_movements(sample_return_id);

COMMENT ON TABLE sample_cost_batches IS '付费采样批次；免费样品不创建记录';
COMMENT ON TABLE sample_return_records IS '样品退回记录；可关联付费批次，也可记录免费样品产生的退货运费';
COMMENT ON TABLE sample_refund_records IS '实际到账退款流水，多笔流水可关联同一次退样';
