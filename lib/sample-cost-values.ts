export const SAMPLE_COST_CHANNELS = [
  { value: "wechat_channels", label: "视频号" },
  { value: "pinduoduo", label: "拼多多" },
  { value: "taobao", label: "淘宝" },
  { value: "wechat_transfer", label: "微信转账" },
  { value: "other", label: "其他" },
] as const;

export const sampleCostChannelLabel = (channel: string, customChannel?: string | null) =>
  channel === "other"
    ? customChannel || "其他"
    : SAMPLE_COST_CHANNELS.find((item) => item.value === channel)?.label || channel;

