export type CostProof = {
  id: string;
  originalName: string;
  sizeBytes: number;
  width: number;
  height: number;
  url: string;
  thumbnailUrl: string;
};

export type CostSample = {
  id: string;
  code: string;
  spec?: string;
  status: string;
  arrivedAt: string;
  archived?: boolean;
  hasActiveReturn?: boolean;
  sampleAmount?: string | number;
};

export type RefundRow = {
  id: string;
  returnId: string;
  receivedAt: string;
  refundAmount: string;
  shippingCompensation: string;
  note?: string;
  createdByName?: string;
  createdAt: string;
  voidedAt?: string;
  voidReason?: string;
  proofs: CostProof[];
};

export type ReturnRow = {
  id: string;
  productId: string;
  costBatchId?: string;
  returnedAt: string;
  returnShipping: string;
  expectedRefund: string;
  receivedRefund: string;
  shippingCompensation: string;
  pendingRefund: string;
  noRefund: boolean;
  refundFailed: boolean;
  status: "pending" | "partial" | "received" | "no_refund" | "failed" | "voided";
  note?: string;
  createdByName?: string;
  createdAt: string;
  voidedAt?: string;
  voidReason?: string;
  samples: CostSample[];
  refunds: RefundRow[];
  proofs: CostProof[];
};

export type CostBatchRow = {
  id: string;
  productId: string;
  sampledAt: string;
  channel: string;
  customChannel?: string;
  orderNo?: string;
  sampleAmount: string;
  purchaseShipping: string;
  note?: string;
  createdByName?: string;
  createdAt: string;
  voidedAt?: string;
  voidReason?: string;
  samples: CostSample[];
  returns: ReturnRow[];
  proofs: CostProof[];
};

export type ProductCostLedgerData = {
  product: { id: string; sku: string; name: string; imageUrls: string[]; storeName?: string; archived: boolean };
  batches: CostBatchRow[];
  freeReturns: ReturnRow[];
  availableSamples: CostSample[];
  totals: {
    samplingSpend: string;
    returnShipping: string;
    refundAmount: string;
    shippingCompensation: string;
    pendingRefund: string;
    netCost: string;
  };
};

export type CostListRow = {
  id: string;
  sku: string;
  name: string;
  imageUrls: string[];
  storeName?: string;
  archived: boolean;
  batchCount: number;
  paidSampleCount: number;
  returnCount: number;
  returnedSampleCount: number;
  samplingSpend: string;
  returnShipping: string;
  refundAmount: string;
  shippingCompensation: string;
  pendingRefund: string;
  netCost: string;
  latestSampledAt?: string;
};
