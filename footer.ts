import type { ContextState } from "./state.js";
import { distributeChars, formatTokens } from "./state.js";
import { COLORS, SEGMENT_LABELS, fg, dim } from "./palette.js";
import { truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";

// Segments displayed in order (liveMessage added dynamically)
const ORDERED_KEYS = ["systemPrompt", "skills", "contextFiles", "history", "toolResults"] as const;

interface BarSegment {
  key: string;
  color: (typeof COLORS)[keyof typeof COLORS];
  tokens: number;
  label: string;
}

function getSegments(state: ContextState): BarSegment[] {
  const segs: BarSegment[] = ORDERED_KEYS.map(k => ({
    key:    k,
    color:  COLORS[k],
    tokens: state[k].tokens,
    label:  SEGMENT_LABELS[k],
  }));
  if (state.liveMessage.tokens > 0) {
    segs.push({ key: "liveMessage", color: COLORS.liveMessage, tokens: state.liveMessage.tokens, label: "live" });
  }
  return segs;
}

export function renderFooter(width: number, state: ContextState): string[] {
  const segs = getSegments(state);
  const totalUsed  = segs.reduce((s, g) => s + g.tokens, 0);
  const freeTokens = Math.max(0, state.contextWindow - totalUsed);
  const realTotal  = state.totalReal ?? totalUsed;

  // ── Line 1: color bar ───────────────────────────────────────────────
  const proportions = [...segs.map(s => s.tokens), freeTokens];
  const totalForBar = proportions.reduce((a, b) => a + b, 0);
  const chars = totalForBar > 0
    ? distributeChars(proportions, width)
    : proportions.map((_, i) => i === proportions.length - 1 ? width : 0);

  let barLine = "";
  for (let i = 0; i < segs.length; i++) {
    const n = chars[i]!;
    if (n > 0) barLine += fg(segs[i]!.color, "█".repeat(n));
  }
  const freeChars = chars[chars.length - 1]!;
  if (freeChars > 0) barLine += fg(COLORS.free, "░".repeat(freeChars));

  // ── Line 2: legend + total ──────────────────────────────────────────
  const legendParts = segs
    .filter(s => s.tokens > 0)
    .map(s => fg(s.color, "■") + dim(` ${s.label} ${formatTokens(s.tokens)}`));
  legendParts.push(fg(COLORS.free, "░") + dim(` free ${formatTokens(freeTokens)}`));

  const pct = state.contextWindow > 0
    ? Math.round((realTotal / state.contextWindow) * 100)
    : 0;
  const totalStr = dim(`  ${formatTokens(realTotal)}/${formatTokens(state.contextWindow)} (${pct}%)  ${state.modelId}`);

  const legendLeft  = legendParts.join(dim("  "));
  const rightWidth  = visibleWidth(totalStr);
  const leftWidth   = width - rightWidth;
  const legendLine  = truncateToWidth(legendLeft, Math.max(1, leftWidth)) +
    " ".repeat(Math.max(0, leftWidth - visibleWidth(legendLeft))) +
    totalStr;

  return [barLine, truncateToWidth(legendLine, width)];
}
