import { matchesKey, truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import type { ContextState } from "./state.js";
import {
  formatTokens,
  computeProportionalHeights,
} from "./state.js";
import type { EpochSnapshot } from "./epochs.js";
import { epochLabel } from "./epochs.js";
import { COLORS, SEGMENT_FULL_LABELS, fg, dim, bold } from "./palette.js";
import type { Color } from "./palette.js";
import { runTiktoken } from "./tokenizer.js";

const SHIFT_RIGHT = "\x1b[1;2C";
const SHIFT_LEFT  = "\x1b[1;2D";

// Unified view of one epoch (current state or saved snapshot)
interface EpochView {
  label:         string;
  systemPrompt:  { tokens: number; details: string[] };
  skills:        { tokens: number; details: string[] };
  contextFiles:  { tokens: number; details: string[] };
  history:       { tokens: number; details: string[] };
  toolResults:   { tokens: number; details: string[] };
  contextWindow: number;
  modelId:       string;
  totalReal:     number | null;
}

function stateToView(state: ContextState): EpochView {
  return {
    label:         "Current",
    systemPrompt:  { tokens: state.systemPrompt.tokens, details: state.systemPrompt.details },
    skills:        { tokens: state.skills.tokens,       details: state.skills.details },
    contextFiles:  { tokens: state.contextFiles.tokens, details: state.contextFiles.details },
    history:       { tokens: state.history.tokens,      details: state.history.details },
    toolResults:   { tokens: state.toolResults.tokens,  details: state.toolResults.details },
    contextWindow: state.contextWindow,
    modelId:       state.modelId,
    totalReal:     state.totalReal,
  };
}

function snapshotToView(s: EpochSnapshot): EpochView {
  return {
    label:         epochLabel(s.timestamp, s.trigger, s.label),
    systemPrompt:  s.systemPrompt,
    skills:        s.skills,
    contextFiles:  s.contextFiles,
    history:       s.history,
    toolResults:   s.toolResults,
    contextWindow: s.contextWindow,
    modelId:       s.modelId,
    totalReal:     s.totalReal,
  };
}

function getView(
  pos: number,
  state: ContextState,
  epochs: EpochSnapshot[],
): EpochView {
  if (pos === 0) return stateToView(state);
  const idx = epochs.length - pos; // 0 = oldest, length-1 = newest saved
  const snap = epochs[Math.max(0, Math.min(epochs.length - 1, idx))];
  return snap ? snapshotToView(snap) : stateToView(state);
}

// ─────────────────────────────────────────────────────────────────────────────
// Box rendering
// ─────────────────────────────────────────────────────────────────────────────

function renderBox(
  fullLabel: string,
  color: Color,
  details: string[],
  tokens: number,
  contextWindow: number,
  height: number,
  width: number,
): string[] {
  const lines: string[] = [];
  const pct     = contextWindow > 0 ? ((tokens / contextWindow) * 100).toFixed(1) : "0.0";
  const tokenStr = `~${formatTokens(tokens)} (${pct}%)`;

  // Top border: ┌─ ■ Label ───── ~Xk (Y%) ─┐
  const lhs     = `■ ${fullLabel}`;
  const rhs     = ` ${tokenStr} `;
  const fixed   = 4 + lhs.length + rhs.length + 2; // ┌─ sp lhs sp fillLen rhs ─┐
  const fill    = Math.max(0, width - fixed);
  const topLine =
    `┌─ ${fg(color, lhs)} ${"─".repeat(fill)}${dim(rhs)}─┐`;
  lines.push(topLine);

  // Content
  const contentH = Math.max(0, height - 2);
  const cw       = width - 4; // "│ " + " │"
  for (let i = 0; i < contentH; i++) {
    const raw   = details[i] ?? "";
    const trunc = truncateToWidth(raw, cw);
    const pad   = " ".repeat(Math.max(0, cw - visibleWidth(trunc)));
    lines.push(`│ ${dim(trunc)}${pad} │`);
  }

  // Bottom border
  lines.push(`└${"─".repeat(Math.max(0, width - 2))}┘`);
  return lines;
}

// ─────────────────────────────────────────────────────────────────────────────
// Panel rendering — fills exactly `availableLines` rows
// ─────────────────────────────────────────────────────────────────────────────

const PANEL_KEYS = [
  "systemPrompt", "skills", "contextFiles", "history", "toolResults",
] as const;
type PanelKey = (typeof PANEL_KEYS)[number];

// Free space always gets a fixed small box — models with huge context windows
// would otherwise swallow the whole overlay with empty space.
const FREE_BOX_H = 3; // top border + 1 content line + bottom border

function renderPanel(view: EpochView, width: number, availableLines: number): string[] {
  const totalUsed  = PANEL_KEYS.reduce((s, k) => s + view[k].tokens, 0);
  const freeTokens = Math.max(0, view.contextWindow - totalUsed);

  // All remaining lines go to used segments, proportionally
  const contentLines = Math.max(PANEL_KEYS.length * 3, availableLines - FREE_BOX_H);
  const heights = computeProportionalHeights(
    PANEL_KEYS.map(k => view[k].tokens),
    contentLines,
    3,
  );

  const lines: string[] = [];
  for (let i = 0; i < PANEL_KEYS.length; i++) {
    const k     = PANEL_KEYS[i]!;
    const color = COLORS[k];
    const seg   = view[k];
    lines.push(...renderBox(SEGMENT_FULL_LABELS[k], color, seg.details, seg.tokens, view.contextWindow, heights[i]!, width));
  }

  // Free space: fixed small box at the bottom
  const pctFree = view.contextWindow > 0
    ? Math.round((freeTokens / view.contextWindow) * 100)
    : 0;
  lines.push(...renderBox(
    SEGMENT_FULL_LABELS.free,
    COLORS.free,
    [`${formatTokens(freeTokens)} available — ${pctFree}% of ${formatTokens(view.contextWindow)} window`],
    freeTokens,
    view.contextWindow,
    FREE_BOX_H,
    width,
  ));

  return lines;
}

// Pad a string to exactly `w` visible characters
function padRight(s: string, w: number): string {
  const vw = visibleWidth(s);
  if (vw >= w) return s;
  return s + " ".repeat(w - vw);
}

// ─────────────────────────────────────────────────────────────────────────────
// Overlay component
// ─────────────────────────────────────────────────────────────────────────────

export class ContextOverlay {
  private position    = 0;   // 0 = current, 1 = newest epoch, 2 = older…
  private compareMode = false;
  private computing   = false;
  private computeDone = false;
  private cachedLines: string[] | null = null;
  private cachedWidth = 0;

  constructor(
    private tui:    { requestRender(): void },
    private state:  ContextState,
    private epochs: EpochSnapshot[],
    private done:   (v: undefined) => void,
  ) {}

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.done(undefined);
      return;
    }

    if (data === SHIFT_RIGHT) {
      if (!this.compareMode) {
        this.compareMode = true;
      } else {
        const maxPos = this.epochs.length;
        if (this.position + 1 < maxPos) this.position++;
      }
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    if (data === SHIFT_LEFT) {
      if (this.compareMode && this.position > 0) {
        this.position--;
      } else if (this.compareMode) {
        this.compareMode = false;
        this.position = 0;
      }
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    if (data === "r" || data === "R") {
      this.recompute();
      return;
    }
  }

  private recompute() {
    if (this.computing) return;
    this.computing  = true;
    this.computeDone = false;
    this.invalidate();
    this.tui.requestRender();

    runTiktoken(this.state).then(result => {
      this.state.systemPrompt.tokens = result.systemPrompt;
      this.state.skills.tokens       = result.skills;
      this.state.contextFiles.tokens = result.contextFiles;
      this.state.history.tokens      = result.history;
      this.state.toolResults.tokens  = result.toolResults;
      this.computing  = false;
      this.computeDone = true;
      this.invalidate();
      this.tui.requestRender();
    }).catch(() => {
      this.computing  = false;
      this.computeDone = false;
      this.invalidate();
      this.tui.requestRender();
    });
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    this.cachedWidth = width;
    this.cachedLines = this.buildLines(width);
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedLines = null;
  }

  private buildLines(width: number): string[] {
    const termH      = (process.stdout.rows || 24);
    const headerH    = 2;
    const helpH      = 1;
    const usableH    = Math.max(6, termH - headerH - helpH);

    const lines: string[] = [];

    // ── Header ──────────────────────────────────────────────────────────
    lines.push(...this.renderHeader(width));

    // ── Panels ──────────────────────────────────────────────────────────
    if (!this.compareMode) {
      const view = getView(this.position, this.state, this.epochs);
      lines.push(...renderPanel(view, width, usableH));
    } else {
      const halfW  = Math.floor((width - 1) / 2);
      const leftV  = getView(this.position + 1, this.state, this.epochs);
      const rightV = getView(this.position,     this.state, this.epochs);
      const leftL  = renderPanel(leftV,  halfW, usableH);
      const rightL = renderPanel(rightV, halfW, usableH);
      for (let i = 0; i < usableH; i++) {
        const la = padRight(leftL[i] ?? "", halfW);
        const lb = rightL[i] ?? "";
        lines.push(`${la}│${lb}`);
      }
    }

    // ── Help ────────────────────────────────────────────────────────────
    lines.push(this.renderHelp(width, !this.compareMode && this.epochs.length > 0));

    return lines;
  }

  private renderHeader(width: number): string[] {
    const maxPos = this.epochs.length;

    let title: string;
    if (!this.compareMode) {
      const view = getView(this.position, this.state, this.epochs);
      title = bold(view.label);
    } else {
      const lv = getView(this.position + 1, this.state, this.epochs);
      const rv = getView(this.position,     this.state, this.epochs);
      title = `${dim(lv.label)}  ${fg(COLORS.history, "│")}  ${bold(rv.label)}`;
    }

    const canLeft  = this.compareMode;
    const canRight = !this.compareMode || this.position + 1 < maxPos;
    const navLeft  = canLeft  ? fg(COLORS.skills, "⇧←") : dim("⇧←");
    const navRight = canRight ? fg(COLORS.skills, "⇧→") : dim("⇧→");

    const status = this.computing
      ? fg(COLORS.liveMessage, " ⟳ computing…")
      : this.computeDone
      ? fg(COLORS.skills, " ✓ tiktoken")
      : dim(" ~estimates");

    const titleLine = ` ${navLeft}  ${title}  ${navRight}${status}`;
    const sep       = dim("─".repeat(width));
    return [truncateToWidth(titleLine, width), sep];
  }

  private renderHelp(width: number, hasEpochs: boolean): string {
    const parts = [
      dim("esc") + " close",
      dim("r")   + " refresh (tiktoken)",
      hasEpochs ? (dim("⇧→") + " compare epochs") : dim("(no epochs yet — use /context-snapshot)"),
    ];
    return truncateToWidth(dim("  ") + parts.join(dim("  ·  ")), width);
  }
}
