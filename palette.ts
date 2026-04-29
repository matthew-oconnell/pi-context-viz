// Color palette for context segments — synthwave / candy
export interface Color {
  r: number;
  g: number;
  b: number;
}

export const COLORS = {
  systemPrompt: { r: 255, g: 113, b: 206 }, // #FF71CE hot pink
  skills:       { r:   5, g: 255, b: 161 }, // #05FFA1 neon green
  contextFiles: { r:   1, g: 205, b: 254 }, // #01CDFE neon cyan
  history:      { r: 255, g: 251, b: 150 }, // #FFFB96 neon yellow
  toolResults:  { r: 185, g: 103, b: 255 }, // #B967FF neon purple
  liveMessage:  { r: 255, g: 255, b: 255 }, // white — currently streaming
  free:         { r:  70, g:  70, b:  80 }, // dark dim grey
} as const;

export type SegmentKey = keyof typeof COLORS;

export const SEGMENT_LABELS: Record<SegmentKey, string> = {
  systemPrompt: "sys",
  skills:       "skills",
  contextFiles: "files",
  history:      "hist",
  toolResults:  "tools",
  liveMessage:  "live",
  free:         "free",
};

export const SEGMENT_FULL_LABELS: Record<SegmentKey, string> = {
  systemPrompt: "System Prompt",
  skills:       "Skills",
  contextFiles: "Context Files",
  history:      "History",
  toolResults:  "Tool Results",
  liveMessage:  "Live (streaming)",
  free:         "Free Space",
};

export function fg(color: Color, text: string): string {
  return `\x1b[38;2;${color.r};${color.g};${color.b}m${text}\x1b[0m`;
}

export function dim(text: string): string {
  return `\x1b[2m${text}\x1b[0m`;
}

export function bold(text: string): string {
  return `\x1b[1m${text}\x1b[0m`;
}
