"use client";
/* eslint-disable @next/next/no-img-element -- 私有凭证缩略图由鉴权接口提供。 */

import { FormEvent, useMemo, useState } from "react";
import { CircleDollarSign, ImagePlus, ReceiptText, X } from "lucide-react";
import { SAMPLE_COST_CHANNELS } from "@/lib/sample-cost-values";
import { apiFetch, useToast } from "./client-utils";
import { blankSamplingCost, localToday, proofFormData, SamplingCostFields, samplingCostPayload, type SamplingCostFormState } from "./sample-cost-fields";
import type { CostBatchRow, CostProof, CostSample, RefundRow, ReturnRow } from "./sample-cost-types";
import { Field, Modal } from "./ui";

function ProofInput({ files, onChange, required }: { files: File[]; onChange: (files: File[]) => void; required?: boolean }) {
  function add(filesToAdd: FileList | null) {
    if (!filesToAdd) return;
    onChange([...files, ...Array.from(filesToAdd).filter((file) => file.type.startsWith("image/"))].slice(0, 5));
  }
  return <Field label="凭证" required={required} hint="最多 5 张，每张不超过 10MB；上传后自动压缩。"><label className="proof-picker"><ImagePlus size={20} /><span>选择截图或照片</span><input type="file" accept="image/*" multiple onChange={(event) => { add(event.target.files); event.currentTarget.value = ""; }} /></label>{files.length > 0 && <div className="pending-proof-list">{files.map((file, index) => <span key={`${file.name}-${file.lastModified}-${index}`}><ReceiptText size={15} /><b>{file.name}</b><small>{(file.size / 1024).toFixed(0)}KB</small><button type="button" onClick={() => onChange(files.filter((_, itemIndex) => itemIndex !== index))}><X size={14} /></button></span>)}</div>}</Field>;
}

export function ProofGallery({ proofs }: { proofs: CostProof[] }) {
  if (!proofs.length) return null;
  return <div className="proof-gallery">{proofs.map((proof) => <a key={proof.id} href={proof.url} target="_blank" rel="noreferrer" title={`${proof.originalName} · ${(proof.sizeBytes / 1024).toFixed(0)}KB`}><img src={proof.thumbnailUrl} alt={proof.originalName} /><span>查看凭证</span></a>)}</div>;
}

export function BackfillCostDialog({ productId, samples, onClose, onDone }: { productId: string; samples: CostSample[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [cost, setCost] = useState<SamplingCostFormState>({ ...blankSamplingCost(), costType: "paid" });
  const [selected, setSelected] = useState<string[]>([]);
  const [proofs, setProofs] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!selected.length) return toast("请选择要关联的实物样品", "error");
    if (!proofs.length) return toast("请上传至少一张采样凭证", "error");
    const normalized = samplingCostPayload(cost);
    if (normalized.costType !== "paid") return;
    setSaving(true);
    try {
      await apiFetch("/api/sample-costs", { method: "POST", body: proofFormData({ productId, sampleIds: selected, details: normalized.details }, proofs) });
      toast("历史采样成本已补录"); onDone();
    } catch (reason) { toast(reason instanceof Error ? reason.message : "补录失败", "error"); }
    finally { setSaving(false); }
  }
  return <Modal title="补录历史采样成本" onClose={onClose} wide><form className="modal-form" onSubmit={submit}><Field label="关联实物样品" required hint="同一件样品只能关联一个有效采样批次。"><div className="sample-check-list">{samples.filter((sample) => !sample.hasActiveReturn).map((sample) => <label key={sample.id} className={selected.includes(sample.id) ? "selected" : ""}><input type="checkbox" checked={selected.includes(sample.id)} onChange={() => setSelected((items) => items.includes(sample.id) ? items.filter((id) => id !== sample.id) : [...items, sample.id])} /><span><b>{sample.code}</b><small>{sample.spec || "未填写规格"} · {sample.status === "returned" ? "已退样" : "当前可关联"}</small></span></label>)}</div></Field><SamplingCostFields value={cost} onChange={setCost} proofs={proofs} onProofsChange={setProofs} paidOnly /><div className="modal-actions"><button type="button" className="button button-ghost" disabled={saving} onClick={onClose}>取消</button><button className="button button-primary" disabled={saving}>{saving ? "正在保存…" : "确认补录"}</button></div></form></Modal>;
}

export function SampleAmountDialog({ sample, onClose, onDone }: { sample: Pick<CostSample, "id" | "code" | "sampleAmount">; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [sampleAmount, setSampleAmount] = useState(String(sample.sampleAmount ?? "0.00"));
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    try {
      await apiFetch(`/api/samples/${sample.id}/cost`, {
        method: "PATCH",
        body: JSON.stringify({ sampleAmount: Number(sampleAmount), reason }),
      });
      toast("单件样品金额已修改");
      onDone();
    } catch (error) { toast(error instanceof Error ? error.message : "修改失败", "error"); }
    finally { setSaving(false); }
  }
  return <Modal title={`修改 ${sample.code} 的样品成本`} onClose={onClose}><form className="modal-form" onSubmit={submit}><div className="single-cost-context"><CircleDollarSign size={22} /><div><b>只修改当前这一件样品</b><span>同批其他样品金额不会改变，本批样品金额合计会自动重新计算；继续沿用原采样凭证。</span></div></div><Field label="单件样品金额" required><div className="input-prefix"><span>¥</span><input type="number" min="0" max="99999999" step="0.01" required value={sampleAmount} onChange={(event) => setSampleAmount(event.target.value)} /></div></Field><Field label="修改原因" required hint="原因和修改前后金额会记录在操作日志中。"><textarea rows={3} required maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="例如：该件样品实际价格与批次平均金额不同" /></Field><div className="modal-actions"><button type="button" className="button button-ghost" disabled={saving} onClick={onClose}>取消</button><button className="button button-primary" disabled={saving || !reason.trim()}>{saving ? "正在保存…" : "保存修改"}</button></div></form></Modal>;
}

export function ReturnDialog({ productId, costBatchId, samples, onClose, onDone }: { productId: string; costBatchId?: string; samples: CostSample[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [selected, setSelected] = useState<string[]>(samples.length === 1 ? [samples[0].id] : []);
  const [returnedAt, setReturnedAt] = useState(localToday());
  const [returnShipping, setReturnShipping] = useState("");
  const [expectedRefund, setExpectedRefund] = useState("");
  const [noRefund, setNoRefund] = useState(false);
  const [note, setNote] = useState("");
  const [proofs, setProofs] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!selected.length) return toast("请选择退回的实物样品", "error");
    if (Number(returnShipping || 0) > 0 && !proofs.length) return toast("产生退货运费时请上传凭证", "error");
    setSaving(true);
    try {
      const payload = { productId, costBatchId: costBatchId || null, sampleIds: selected, returnedAt, returnShipping: Number(returnShipping || 0), expectedRefund: noRefund ? 0 : Number(expectedRefund || 0), noRefund, note: note || null };
      const body = proofs.length ? proofFormData(payload, proofs) : JSON.stringify(payload);
      await apiFetch("/api/sample-returns", { method: "POST", body });
      toast(`已登记 ${selected.length} 件退样`); onDone();
    } catch (reason) { toast(reason instanceof Error ? reason.message : "退样登记失败", "error"); }
    finally { setSaving(false); }
  }
  return <Modal title={costBatchId ? "登记退样" : "登记免费样品退样费用"} onClose={onClose} wide><form className="modal-form" onSubmit={submit}><Field label="选择退样实物" required><div className="sample-check-list">{samples.map((sample) => <label key={sample.id} className={selected.includes(sample.id) ? "selected" : ""}><input type="checkbox" checked={selected.includes(sample.id)} onChange={() => setSelected((items) => items.includes(sample.id) ? items.filter((id) => id !== sample.id) : [...items, sample.id])} /><span><b>{sample.code}</b><small>{sample.spec || "未填写规格"} · {sample.status === "returned" ? "历史已退样" : "待退样"}</small></span></label>)}</div></Field><div className="form-grid"><Field label="退样日期" required><input type="date" required value={returnedAt} onChange={(event) => setReturnedAt(event.target.value)} /></Field><Field label="退货运费"><div className="input-prefix"><span>¥</span><input type="number" min="0" step="0.01" value={returnShipping} onChange={(event) => setReturnShipping(event.target.value)} /></div></Field><Field label="退款处理" className="field-full"><label className="inline-checkbox"><input type="checkbox" checked={noRefund} onChange={(event) => { setNoRefund(event.target.checked); if (event.target.checked) setExpectedRefund(""); }} />无需退款</label></Field>{!noRefund && <Field label="预计退款金额" required><div className="input-prefix"><span>¥</span><input type="number" min="0.01" step="0.01" required value={expectedRefund} onChange={(event) => setExpectedRefund(event.target.value)} /></div></Field>}<Field label="退样备注"><textarea rows={2} maxLength={500} value={note} onChange={(event) => setNote(event.target.value)} /></Field></div><ProofInput files={proofs} onChange={setProofs} required={Number(returnShipping || 0) > 0} /><div className="modal-actions"><button type="button" className="button button-ghost" disabled={saving} onClick={onClose}>取消</button><button className="button button-primary" disabled={saving}>{saving ? "正在保存…" : "确认退样"}</button></div></form></Modal>;
}

export function RefundDialog({ record, onClose, onDone }: { record: ReturnRow; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [receivedAt, setReceivedAt] = useState(localToday());
  const [refundAmount, setRefundAmount] = useState(record.pendingRefund !== "0.00" ? record.pendingRefund : "");
  const [shippingCompensation, setShippingCompensation] = useState("");
  const [note, setNote] = useState("");
  const [proofs, setProofs] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!proofs.length) return toast("退款到账请上传至少一张凭证", "error");
    setSaving(true);
    try {
      const payload = { receivedAt, refundAmount: Number(refundAmount || 0), shippingCompensation: Number(shippingCompensation || 0), note: note || null };
      await apiFetch(`/api/sample-returns/${record.id}/refunds`, { method: "POST", body: proofFormData(payload, proofs) });
      toast("退款到账记录已保存"); onDone();
    } catch (reason) { toast(reason instanceof Error ? reason.message : "退款登记失败", "error"); }
    finally { setSaving(false); }
  }
  return <Modal title="登记退款到账" onClose={onClose}><form className="modal-form" onSubmit={submit}><div className="refund-context"><CircleDollarSign size={22} /><div><b>预计退款 ¥{record.expectedRefund}</b><span>已到账 ¥{record.receivedRefund} · 待到账 ¥{record.pendingRefund}</span></div></div><div className="form-grid"><Field label="到账日期" required><input type="date" required value={receivedAt} onChange={(event) => setReceivedAt(event.target.value)} /></Field><Field label="商品退款"><div className="input-prefix"><span>¥</span><input type="number" min="0" step="0.01" value={refundAmount} onChange={(event) => setRefundAmount(event.target.value)} /></div></Field><Field label="运费补偿"><div className="input-prefix"><span>¥</span><input type="number" min="0" step="0.01" value={shippingCompensation} onChange={(event) => setShippingCompensation(event.target.value)} /></div></Field><Field label="到账备注"><textarea rows={2} maxLength={500} value={note} onChange={(event) => setNote(event.target.value)} /></Field></div><ProofInput files={proofs} onChange={setProofs} required /><div className="modal-actions"><button type="button" className="button button-ghost" disabled={saving} onClick={onClose}>取消</button><button className="button button-primary" disabled={saving}>{saving ? "正在保存…" : "确认到账"}</button></div></form></Modal>;
}

export type EditTarget = { kind: "cost"; row: CostBatchRow } | { kind: "return"; row: ReturnRow } | { kind: "refund"; row: RefundRow };

export function EditFinancialDialog({ target, onClose, onDone }: { target: EditTarget; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const initial = useMemo(() => target.kind === "cost" ? {
    date: target.row.sampledAt, first: target.row.sampleAmount, second: target.row.purchaseShipping,
    channel: target.row.channel, customChannel: target.row.customChannel || "", orderNo: target.row.orderNo || "", note: target.row.note || "", noRefund: false, refundFailed: false,
  } : target.kind === "return" ? {
    date: target.row.returnedAt, first: target.row.returnShipping, second: target.row.expectedRefund,
    channel: "", customChannel: "", orderNo: "", note: target.row.note || "", noRefund: target.row.noRefund, refundFailed: target.row.refundFailed,
  } : {
    date: target.row.receivedAt, first: target.row.refundAmount, second: target.row.shippingCompensation,
    channel: "", customChannel: "", orderNo: "", note: target.row.note || "", noRefund: false, refundFailed: false,
  }, [target]);
  const [form, setForm] = useState(initial);
  const [proofs, setProofs] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault(); setSaving(true);
    try {
      if (target.kind === "cost") await apiFetch(`/api/sample-costs/${target.row.id}`, { method: "PATCH", body: JSON.stringify({ sampledAt: form.date, channel: form.channel, customChannel: form.channel === "other" ? form.customChannel : null, orderNo: form.orderNo || null, purchaseShipping: Number(form.second || 0), note: form.note || null }) });
      if (target.kind === "return") {
        const payload = { returnedAt: form.date, returnShipping: Number(form.first || 0), expectedRefund: form.noRefund ? 0 : Number(form.second || 0), noRefund: form.noRefund, refundFailed: form.refundFailed, note: form.note || null };
        await apiFetch(`/api/sample-returns/${target.row.id}`, { method: "PATCH", body: proofs.length ? proofFormData(payload, proofs) : JSON.stringify(payload) });
      }
      if (target.kind === "refund") await apiFetch(`/api/sample-refunds/${target.row.id}`, { method: "PATCH", body: JSON.stringify({ receivedAt: form.date, refundAmount: Number(form.first || 0), shippingCompensation: Number(form.second || 0), note: form.note || null }) });
      toast("记录已修改"); onDone();
    } catch (reason) { toast(reason instanceof Error ? reason.message : "修改失败", "error"); }
    finally { setSaving(false); }
  }
  const title = target.kind === "cost" ? "修改采样成本" : target.kind === "return" ? "修改退样记录" : "修改退款到账";
  return <Modal title={title} onClose={onClose}><form className="modal-form" onSubmit={submit}><div className="form-grid"><Field label={target.kind === "cost" ? "采样日期" : target.kind === "return" ? "退样日期" : "到账日期"} required><input type="date" required value={form.date} onChange={(event) => setForm({ ...form, date: event.target.value })} /></Field>{target.kind === "cost" && <><Field label="采样渠道" required><select value={form.channel} onChange={(event) => setForm({ ...form, channel: event.target.value })}>{SAMPLE_COST_CHANNELS.map((channel) => <option key={channel.value} value={channel.value}>{channel.label}</option>)}</select></Field>{form.channel === "other" && <Field label="其他渠道" required><input required value={form.customChannel} onChange={(event) => setForm({ ...form, customChannel: event.target.value })} /></Field>}<Field label="渠道订单号"><input value={form.orderNo} onChange={(event) => setForm({ ...form, orderNo: event.target.value })} /></Field></>}
      <Field label={target.kind === "cost" ? "单件金额合计" : target.kind === "return" ? "退货运费" : "商品退款"} hint={target.kind === "cost" ? "请在下方实物编号旁逐件修改" : undefined}><div className="input-prefix"><span>¥</span><input type="number" min="0" step="0.01" disabled={target.kind === "cost"} value={form.first} onChange={(event) => setForm({ ...form, first: event.target.value })} /></div></Field>
      {target.kind === "return" && <Field label="退款处理" className="field-full"><div className="edit-refund-flags"><label className="inline-checkbox"><input type="checkbox" disabled={target.row.refunds.some((refund) => !refund.voidedAt)} checked={form.noRefund} onChange={(event) => setForm({ ...form, noRefund: event.target.checked, refundFailed: false, second: event.target.checked ? "0" : form.second })} />无需退款</label>{!form.noRefund && <label className="inline-checkbox"><input type="checkbox" checked={form.refundFailed} onChange={(event) => setForm({ ...form, refundFailed: event.target.checked })} />退款失败，停止计入待退款</label>}</div></Field>}
      <Field label={target.kind === "cost" ? "采购运费" : target.kind === "return" ? "预计退款" : "运费补偿"}><div className="input-prefix"><span>¥</span><input type="number" min="0" step="0.01" disabled={target.kind === "return" && form.noRefund} value={form.second} onChange={(event) => setForm({ ...form, second: event.target.value })} /></div></Field>
      <Field label="备注" className="field-full"><textarea rows={3} maxLength={500} value={form.note} onChange={(event) => setForm({ ...form, note: event.target.value })} /></Field></div>{target.kind === "return" && Number(form.first || 0) > 0 && target.row.proofs.length === 0 && <ProofInput files={proofs} onChange={setProofs} required />}<div className="modal-actions"><button type="button" className="button button-ghost" disabled={saving} onClick={onClose}>取消</button><button className="button button-primary" disabled={saving}>{saving ? "正在保存…" : "保存修改"}</button></div></form></Modal>;
}

export async function voidFinancialRecord(target: EditTarget, toast: ReturnType<typeof useToast>, onDone: () => void) {
  const reason = window.prompt("请输入作废原因。记录会保留，但不再参与统计：")?.trim();
  if (!reason) return;
  const url = target.kind === "cost" ? `/api/sample-costs/${target.row.id}` : target.kind === "return" ? `/api/sample-returns/${target.row.id}` : `/api/sample-refunds/${target.row.id}`;
  try { await apiFetch(url, { method: "DELETE", body: JSON.stringify({ reason }) }); toast("记录已作废"); onDone(); }
  catch (error) { toast(error instanceof Error ? error.message : "作废失败", "error"); }
}
