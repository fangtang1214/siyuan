"use client";

import { ImagePlus, ReceiptText, X } from "lucide-react";
import { SAMPLE_COST_CHANNELS } from "@/lib/sample-cost-values";
import { Field } from "./ui";

export type SamplingCostFormState = {
  costType: "free" | "paid";
  sampledAt: string;
  channel: (typeof SAMPLE_COST_CHANNELS)[number]["value"];
  customChannel: string;
  orderNo: string;
  sampleAmount: string;
  purchaseShipping: string;
  note: string;
};

export function localToday() {
  const date = new Date();
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 10);
}

export const blankSamplingCost = (): SamplingCostFormState => ({
  costType: "free",
  sampledAt: localToday(),
  channel: "wechat_channels",
  customChannel: "",
  orderNo: "",
  sampleAmount: "",
  purchaseShipping: "",
  note: "",
});

export function samplingCostPayload(value: SamplingCostFormState) {
  if (value.costType === "free") return { costType: "free" as const };
  return {
    costType: "paid" as const,
    details: {
      sampledAt: value.sampledAt,
      channel: value.channel,
      customChannel: value.channel === "other" ? value.customChannel : null,
      orderNo: value.orderNo || null,
      sampleAmount: Number(value.sampleAmount || 0),
      purchaseShipping: Number(value.purchaseShipping || 0),
      note: value.note || null,
    },
  };
}

export function proofFormData(payload: unknown, proofs: File[]) {
  const form = new FormData();
  form.append("payload", JSON.stringify(payload));
  for (const proof of proofs) form.append("proofs", proof, proof.name);
  return form;
}

export function SamplingCostFields({
  value,
  onChange,
  proofs,
  onProofsChange,
  paidOnly = false,
}: {
  value: SamplingCostFormState;
  onChange: (value: SamplingCostFormState) => void;
  proofs: File[];
  onProofsChange: (files: File[]) => void;
  paidOnly?: boolean;
}) {
  const set = <K extends keyof SamplingCostFormState>(key: K, next: SamplingCostFormState[K]) => onChange({ ...value, [key]: next });
  function addProofs(files: FileList | null) {
    if (!files) return;
    const images = Array.from(files).filter((file) => file.type.startsWith("image/"));
    onProofsChange([...proofs, ...images].slice(0, 5));
  }
  return <div className="sampling-cost-fields">
    {!paidOnly && <div className="cost-type-picker" role="radiogroup" aria-label="采样类型">
      <label className={value.costType === "free" ? "selected" : ""}>
        <input type="radio" checked={value.costType === "free"} onChange={() => set("costType", "free")} />
        <span><b>免费样品</b><small>不产生采样费用</small></span>
      </label>
      <label className={value.costType === "paid" ? "selected" : ""}>
        <input type="radio" checked={value.costType === "paid"} onChange={() => set("costType", "paid")} />
        <span><b>付费采样</b><small>记录金额和付款凭证</small></span>
      </label>
    </div>}
    {paidOnly && <p className="paid-cost-intro">本入口登记付费采样，金额按本批订单总额填写。</p>}
    {value.costType === "paid" && <div className="paid-cost-fields">
      <div className="form-grid">
        <Field label="采样下单日期" required><input type="date" required value={value.sampledAt} onChange={(event) => set("sampledAt", event.target.value)} /></Field>
        <Field label="采样渠道" required><select value={value.channel} onChange={(event) => set("channel", event.target.value as SamplingCostFormState["channel"])}>{SAMPLE_COST_CHANNELS.map((channel) => <option key={channel.value} value={channel.value}>{channel.label}</option>)}</select></Field>
        {value.channel === "other" && <Field label="其他渠道" required><input required maxLength={100} value={value.customChannel} onChange={(event) => set("customChannel", event.target.value)} placeholder="填写渠道名称" /></Field>}
        <Field label="渠道订单号" hint="选填"><input maxLength={120} value={value.orderNo} onChange={(event) => set("orderNo", event.target.value)} /></Field>
        <Field label="样品总金额" required><div className="input-prefix"><span>¥</span><input type="number" min="0" step="0.01" required value={value.sampleAmount} onChange={(event) => set("sampleAmount", event.target.value)} /></div></Field>
        <Field label="采购运费" required><div className="input-prefix"><span>¥</span><input type="number" min="0" step="0.01" required value={value.purchaseShipping} onChange={(event) => set("purchaseShipping", event.target.value)} /></div></Field>
        <Field label="采样备注" className="field-full"><textarea rows={2} maxLength={500} value={value.note} onChange={(event) => set("note", event.target.value)} /></Field>
      </div>
      <Field label="采样凭证" required hint="最多 5 张，每张不超过 10MB；系统会在保持文字清晰的情况下自动压缩。">
        <label className="proof-picker"><ImagePlus size={20} /><span>选择截图或照片</span><input type="file" accept="image/*" multiple onChange={(event) => { addProofs(event.target.files); event.currentTarget.value = ""; }} /></label>
        {proofs.length > 0 && <div className="pending-proof-list">{proofs.map((file, index) => <span key={`${file.name}-${file.lastModified}-${index}`}><ReceiptText size={15} /><b>{file.name}</b><small>{(file.size / 1024).toFixed(0)}KB</small><button type="button" onClick={() => onProofsChange(proofs.filter((_, itemIndex) => itemIndex !== index))} aria-label={`移除 ${file.name}`}><X size={14} /></button></span>)}</div>}
      </Field>
    </div>}
  </div>;
}
