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

const ARROW_RIGHT = "\x1b[C";
const ARROW_LEFT  = "\x1b[D";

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

    if (data === ARROW_LEFT) {
      // Back in time → older
      if (!this.compareMode && this.epochs.length > 0) {
        // Enter compare: [newest epoch | current]
        this.compareMode = true;
        this.position    = 1;
      } else if (this.compareMode && this.position < this.epochs.length) {
        // Slide the window one step older
        this.position++;
      }
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    if (data === ARROW_RIGHT) {
      // Forward in time → newer
      if (this.compareMode) {
        if (this.position > 1) {
          this.position--;
        } else {
          // Back to single panel showing current
          this.compareMode = false;
          this.position    = 0;
        }
        this.invalidate();
        this.tui.requestRender();
      }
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
    const termH   = process.stdout.rows || 24;
    const PAD_X   = 8;  // whitespace on left and right
    const PAD_TOP = 1;  // blank line after nav bar
    const PAD_BOT = 1;  // blank line before help
    const COL_H   = 2;  // epoch name + underline separator
    const HELP_H  = 1;
    const NAV_H   = 2;  // nav bar + separator

    const overhead = NAV_H + PAD_TOP + COL_H + PAD_BOT + HELP_H;
    const usableH  = Math.max(6, termH - overhead);
    const innerW   = Math.max(10, width - PAD_X * 2);
    const pad      = (s: string) => " ".repeat(PAD_X) + s;

    const lines: string[] = [];

    // ── Nav bar ─────────────────────────────────────────────────────────
    lines.push(...this.renderNav(width));

    // ── Top padding ─────────────────────────────────────────────────────
    lines.push("");

    // ── Column headers + panels ─────────────────────────────────────────
    if (!this.compareMode) {
      const view = getView(this.position, this.state, this.epochs);

      lines.push(pad(this.renderColHeader(view, innerW)));
      lines.push(pad(dim("─".repeat(innerW))));

      for (const l of renderPanel(view, innerW, usableH)) {
        lines.push(pad(l));
      }
    } else {
      const DIVIDER   = "     │     "; // 5 spaces each side
      const DIVIDER_W  = DIVIDER.length;
      const halfW  = Math.floor((innerW - DIVIDER_W) / 2);
      // left panel = older (position), right panel = newer (position - 1)
      const leftV  = getView(this.position,     this.state, this.epochs);
      const rightV = getView(this.position - 1, this.state, this.epochs);

      // Side-by-side column headers
      const lh = this.renderColHeader(leftV,  halfW);
      const rh = this.renderColHeader(rightV, halfW);
      lines.push(pad(padRight(lh, halfW) + dim(DIVIDER) + rh));
      lines.push(pad(dim("─".repeat(halfW)) + dim("─".repeat(DIVIDER_W - 1) + "┼") + dim("─".repeat(halfW))));

      // Side-by-side panels
      const leftL  = renderPanel(leftV,  halfW, usableH);
      const rightL = renderPanel(rightV, halfW, usableH);
      for (let i = 0; i < usableH; i++) {
        const la = padRight(leftL[i] ?? "", halfW);
        const lb = rightL[i] ?? "";
        lines.push(pad(`${la}${DIVIDER}${lb}`));
      }
    }

    // ── Bottom padding + help ────────────────────────────────────────────
    lines.push("");
    lines.push(this.renderHelp(width, this.epochs.length > 0));

    return lines;
  }

  // Minimal nav bar: just status and hint that epoch nav is available
  private renderNav(width: number): string[] {
    const canLeft  = !this.compareMode
      ? this.epochs.length > 0
      : this.position < this.epochs.length;
    const canRight = this.compareMode;

    const navLeft  = canLeft  ? fg(COLORS.skills,      "←") : dim("←");
    const navRight = canRight ? fg(COLORS.skills,      "→") : dim("→");

    const status = this.computing
      ? fg(COLORS.liveMessage, "⟳ computing tiktoken…")
      : this.computeDone
      ? fg(COLORS.skills,      "✓ tiktoken")
      : dim("~char estimates");

    const nav = `${navLeft} ${navRight}  ${dim("epochs")}   ${status}`;
    return [truncateToWidth(nav, width), dim("─".repeat(width))];
  }

  // Per-column epoch title with token total on the right
  private renderColHeader(view: EpochView, width: number): string {
    const totalUsed = (Object.keys(view) as (keyof EpochView)[])
      .filter(k => k !== "label" && k !== "contextWindow" && k !== "modelId" && k !== "totalReal")
      .reduce((s, k) => {
        const seg = view[k] as any;
        return s + (typeof seg?.tokens === "number" ? seg.tokens : 0);
      }, 0);
    const pct      = view.contextWindow > 0
      ? Math.round((totalUsed / view.contextWindow) * 100) : 0;
    const right    = dim(`  ${formatTokens(totalUsed)} / ${formatTokens(view.contextWindow)}  (${pct}%)`);
    const label    = bold(fg(COLORS.history, view.label));
    const gap      = Math.max(1, width - visibleWidth(view.label) - visibleWidth(right));
    return truncateToWidth(label + " ".repeat(gap) + right, width);
  }

  private renderHelp(width: number, hasEpochs: boolean): string {
    const parts = [
      dim("esc") + " close",
      dim("r")   + " refresh (tiktoken)",
      hasEpochs ? (dim("←→") + " browse epochs") : dim("←→  (save an epoch with /context-snapshot)"),
    ];
    return truncateToWidth("  " + parts.join(dim("   ·   ")), width);
  }
}
