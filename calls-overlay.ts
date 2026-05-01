import { matchesKey, truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import { writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { COLORS, fg, dim, bold } from "./palette.js";
import type { Color } from "./palette.js";
import type { CallRingBuffer, CallEntry } from "./calls.js";
import { formatTokens } from "./state.js";

const ARROW_RIGHT = "\x1b[C";
const ARROW_LEFT  = "\x1b[D";
const MAX_LINES   = 3000; // safety cap on rendered content lines

// ─────────────────────────────────────────────────────────────────────────────
// JSON syntax highlighter
// ─────────────────────────────────────────────────────────────────────────────

// Role values get the same colors as context segments
const ROLE_COLORS: Record<string, Color> = {
  system:      COLORS.systemPrompt,
  user:        COLORS.history,
  assistant:   COLORS.skills,
  tool:        COLORS.toolResults,
};

// Content block types get colors too
const TYPE_COLORS: Record<string, Color> = {
  text:        COLORS.history,
  tool_use:    COLORS.toolResults,
  tool_result: COLORS.toolResults,
  image:       COLORS.contextFiles,
};

/** Walk a JSON string to find the colon position after the first key. Returns -1 if not a key-value line. */
function findColonPos(s: string): number {
  if (!s.startsWith('"')) return -1;
  let i = 1;
  while (i < s.length) {
    if (s[i] === "\\") { i += 2; continue; }
    if (s[i] === '"') {
      let j = i + 1;
      while (j < s.length && (s[j] === " " || s[j] === "\t")) j++;
      return s[j] === ":" ? j : -1;
    }
    i++;
  }
  return -1;
}

function colorVal(raw: string, key: string): string {
  const trimmed  = raw.trimEnd();
  const hasComma = trimmed.endsWith(",");
  const val      = hasComma ? trimmed.slice(0, -1).trimEnd() : trimmed;
  const comma    = hasComma ? dim(",") : "";

  if (val.startsWith('"') && val.endsWith('"')) {
    const inner = val.slice(1, -1);
    if (key === "role" && ROLE_COLORS[inner])  return fg(ROLE_COLORS[inner]!, val) + comma;
    if (key === "type" && TYPE_COLORS[inner])  return fg(TYPE_COLORS[inner]!, val) + comma;
    return fg(COLORS.liveMessage, val) + comma;
  }

  if (val === "true" || val === "false" || val === "null") return fg(COLORS.contextFiles, val) + comma;
  if (/^-?\d/.test(val)) return fg(COLORS.contextFiles, val) + comma;

  // Object/array opener or empty — leave dim
  return dim(raw);
}

export function colorJsonLine(line: string): string {
  const trimmed = line.trimStart();
  const indent  = " ".repeat(line.length - trimmed.length);

  const colonPos = findColonPos(trimmed);
  if (colonPos >= 0) {
    const rawKey     = trimmed.slice(0, colonPos).trimEnd();
    const key        = rawKey.slice(1, -1); // strip surrounding quotes
    const afterColon = trimmed.slice(colonPos + 1).replace(/^ /, ""); // one space after colon
    return `${indent}${fg(COLORS.contextFiles, rawKey)}${dim(":")} ${colorVal(afterColon, key)}`;
  }

  // Standalone string (array element)
  const noComma  = trimmed.endsWith(",") ? trimmed.slice(0, -1).trimEnd() : trimmed.trimEnd();
  const trailComma = trimmed.length > noComma.length ? dim(",") : "";

  if (noComma.startsWith('"') && noComma.endsWith('"')) {
    return `${indent}${fg(COLORS.liveMessage, noComma)}${trailComma}`;
  }
  if (noComma === "true" || noComma === "false" || noComma === "null") {
    return `${indent}${fg(COLORS.contextFiles, noComma)}${trailComma}`;
  }
  if (/^-?\d/.test(noComma)) {
    return `${indent}${fg(COLORS.contextFiles, noComma)}${trailComma}`;
  }

  // Structural: braces, brackets, commas on their own line
  return dim(line);
}

function renderJson(obj: unknown): string[] {
  const raw = JSON.stringify(obj, null, 2).split("\n");
  const out: string[] = [];
  for (const line of raw) {
    out.push(colorJsonLine(line));
    if (out.length >= MAX_LINES) {
      out.push(dim("… (truncated)"));
      break;
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pane renderer
// ─────────────────────────────────────────────────────────────────────────────

function renderScrollPane(
  title:    string,
  color:    Color,
  content:  string[],
  scroll:   number,
  paneW:    number,
  paneH:    number,
  active:   boolean,
): string[] {
  const innerW  = Math.max(1, paneW - 4); // "│ " + content + " │"
  const innerH  = Math.max(1, paneH - 2); // top + bottom border
  const border  = (s: string) => active ? fg(color, s) : dim(s);

  const titleStr  = ` ${active ? bold(title) : title} `;
  const dashCount = Math.max(0, paneW - 2 - visibleWidth(titleStr) - 2);
  const topBorder = border(`┌─${titleStr}${"─".repeat(dashCount)}┐`);

  const lines: string[] = [topBorder];
  for (let i = 0; i < innerH; i++) {
    const raw       = content[scroll + i] ?? "";
    const truncated = truncateToWidth(raw, innerW);
    const padding   = " ".repeat(Math.max(0, innerW - visibleWidth(truncated)));
    const b         = border("│");
    lines.push(`${b} ${truncated}${padding} ${b}`);
  }
  lines.push(border(`└${"─".repeat(paneW - 2)}┘`));
  return lines;
}

// ─────────────────────────────────────────────────────────────────────────────
// Content builders — left (request) and right (response)
// ─────────────────────────────────────────────────────────────────────────────

function buildRequestContent(entry: CallEntry): string[] {
  const lines: string[] = [];
  lines.push(dim("── Request Payload ──────────────────────────────────────────"));
  lines.push("");
  lines.push(...renderJson(entry.request));
  return lines;
}

function buildResponseContent(entry: CallEntry): string[] {
  const lines: string[] = [];
  lines.push(dim("── Response ─────────────────────────────────────────────────"));
  lines.push("");
  if (!entry.response) {
    lines.push(dim("(response not yet received)"));
    return lines;
  }
  lines.push(...renderJson(entry.response));
  return lines;
}

// ─────────────────────────────────────────────────────────────────────────────
// Overlay class
// ─────────────────────────────────────────────────────────────────────────────

export interface EditorRequest {
  requestFile:  string;
  responseFile: string;
}

export class CallsOverlay {
  private callIdx:       number  = 0;
  private activePane:    "left" | "right" = "left";
  private scrollLeft:    number  = 0;
  private scrollRight:   number  = 0;
  private ctrlWPending:  boolean = false;

  private leftContent:   string[] = [];
  private rightContent:  string[] = [];
  private cachedLines:   string[] | null = null;
  private cachedWidth:   number = 0;

  constructor(
    private tui:   any,
    private calls: CallRingBuffer,
    private done:  (result: EditorRequest | undefined) => void,
  ) {
    this.generateContent();
  }

  private generateContent(): void {
    const all = this.calls.getAll();
    if (all.length === 0) {
      this.leftContent  = [dim("No API calls recorded yet — make a request first.")];
      this.rightContent = [dim("Response will appear here.")];
      return;
    }
    const entry        = all[all.length - 1 - this.callIdx]!;
    this.leftContent   = buildRequestContent(entry);
    this.rightContent  = buildResponseContent(entry);
  }

  private paneInnerH(): number {
    const termH = process.stdout.rows || 24;
    // NAV(2) + PAD_TOP(1) + border_top(1) + border_bot(1) + PAD_BOT(1) + HELP(1) = 7
    return Math.max(1, termH - 7 - 2);
  }

  private maxScroll(content: string[]): number {
    return Math.max(0, content.length - this.paneInnerH());
  }

  handleInput(data: string): void {
    // ── Ctrl+W W — switch active pane ─────────────────────────────────────
    if (this.ctrlWPending) {
      this.ctrlWPending = false;
      if (data === "w" || data === "W") {
        this.activePane = this.activePane === "left" ? "right" : "left";
        this.cachedLines = null;
        this.tui.requestRender();
      }
      return;
    }
    if (data === "\x17") { // Ctrl+W
      this.ctrlWPending = true;
      return;
    }

    // ── Esc — close ────────────────────────────────────────────────────────
    if (matchesKey(data, "escape")) {
      this.done(undefined);
      return;
    }

    // ── e — open current call in $EDITOR as raw JSON ──────────────────────────
    if (data === "e" || data === "E") {
      this.openInEditor();
      return;
    }

    const all = this.calls.getAll();

    // ── ← → — navigate calls ──────────────────────────────────────────────
    if (data === ARROW_LEFT) {
      if (this.callIdx < all.length - 1) {
        this.callIdx++;
        this.scrollLeft = this.scrollRight = 0;
        this.generateContent();
        this.cachedLines = null;
        this.tui.requestRender();
      }
      return;
    }
    if (data === ARROW_RIGHT) {
      if (this.callIdx > 0) {
        this.callIdx--;
        this.scrollLeft = this.scrollRight = 0;
        this.generateContent();
        this.cachedLines = null;
        this.tui.requestRender();
      }
      return;
    }

    // ── vim scroll ─────────────────────────────────────────────────────────
    const content  = this.activePane === "left" ? this.leftContent : this.rightContent;
    const maxS     = this.maxScroll(content);
    const halfPage = Math.max(1, Math.floor(this.paneInnerH() / 2));

    const scroll = (delta: number) => {
      if (this.activePane === "left") {
        this.scrollLeft  = Math.max(0, Math.min(maxS, this.scrollLeft  + delta));
      } else {
        this.scrollRight = Math.max(0, Math.min(maxS, this.scrollRight + delta));
      }
      this.cachedLines = null;
      this.tui.requestRender();
    };

    const jumpTo = (pos: number) => {
      if (this.activePane === "left") this.scrollLeft  = pos;
      else                            this.scrollRight = pos;
      this.cachedLines = null;
      this.tui.requestRender();
    };

    if (data === "j")    { scroll(+1);        return; }
    if (data === "k")    { scroll(-1);        return; }
    if (data === "\x04") { scroll(+halfPage); return; } // Ctrl+D
    if (data === "\x15") { scroll(-halfPage); return; } // Ctrl+U
    if (data === "g")    { jumpTo(0);         return; }
    if (data === "G")    { jumpTo(maxS);      return; }
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    this.cachedWidth  = width;
    this.cachedLines  = this.buildLines(width);
    return this.cachedLines;
  }

  private buildLines(width: number): string[] {
    const termH    = process.stdout.rows || 24;
    const PAD_X    = 4;
    const DIVIDER  = "     │     "; // 5 spaces each side = 11 chars
    const DIV_W    = DIVIDER.length;
    const innerW   = Math.max(20, width - PAD_X * 2);
    const halfW    = Math.floor((innerW - DIV_W) / 2);
    // NAV(2) + PAD_TOP(1) + PAD_BOT(1) + HELP(1) = 5 overhead; rest for panes
    const paneH    = Math.max(4, termH - 5);
    const pad      = (s: string) => " ".repeat(PAD_X) + s;

    const lines: string[] = [];

    // ── Nav bar ──────────────────────────────────────────────────────────────
    lines.push(this.buildNavLine(width));
    lines.push(dim("─".repeat(width)));

    // ── Top padding ──────────────────────────────────────────────────────────
    lines.push("");

    // ── Two panes ────────────────────────────────────────────────────────────
    const leftPane  = renderScrollPane(
      "Request",  COLORS.systemPrompt, this.leftContent,
      this.scrollLeft,  halfW, paneH, this.activePane === "left",
    );
    const rightPane = renderScrollPane(
      "Response", COLORS.skills, this.rightContent,
      this.scrollRight, halfW, paneH, this.activePane === "right",
    );

    for (let i = 0; i < paneH; i++) {
      const l = leftPane[i]  ?? " ".repeat(halfW);
      const r = rightPane[i] ?? "";
      lines.push(pad(l + dim(DIVIDER) + r));
    }

    // ── Bottom padding + help ─────────────────────────────────────────────────
    lines.push("");
    lines.push(this.buildHelpLine(width));

    return lines;
  }

  private buildNavLine(width: number): string {
    const all = this.calls.getAll();
    if (all.length === 0) return dim("  No API calls recorded yet");

    const total      = all.length;
    const displayNum = total - this.callIdx;
    const entry      = all[all.length - 1 - this.callIdx]!;
    const time       = new Date(entry.timestamp).toLocaleTimeString();
    const tools      = entry.tools.length > 0
      ? entry.tools.map(t => fg(COLORS.toolResults, t)).join(dim(" › "))
      : dim("no tools");
    const tok        = entry.inputTokens != null
      ? `~${formatTokens(entry.inputTokens)}`
      : dim("~?");

    const canLeft  = this.callIdx < all.length - 1;
    const canRight = this.callIdx > 0;
    const lArr     = canLeft  ? fg(COLORS.skills, "←") : dim("←");
    const rArr     = canRight ? fg(COLORS.skills, "→") : dim("→");

    const info = `${lArr} ${rArr}  call ${bold(String(displayNum))}/${total}  ·  ${dim(time)}  ·  ${dim(entry.model)}  ·  ${tools}  ·  ${tok}`;
    return truncateToWidth("  " + info, width);
  }

  private openInEditor(): void {
    const all = this.calls.getAll();
    if (all.length === 0) return;
    const entry = all[all.length - 1 - this.callIdx]!;
    const reqFile  = `/tmp/pi-call-${entry.callNum}-request.json`;
    const resFile  = `/tmp/pi-call-${entry.callNum}-response.json`;
    writeFileSync(reqFile,  JSON.stringify(entry.request,  null, 2));
    writeFileSync(resFile,  JSON.stringify(entry.response ?? null, null, 2));
    this.done({ requestFile: reqFile, responseFile: resFile });
  }

  private buildHelpLine(width: number): string {
    const parts = [
      dim("esc") + " close",
      dim("e")   + " open in editor",
      dim("←→")  + " prev/next call",
      dim("^W w") + " switch pane",
      dim("j k")  + " scroll",
      dim("g G")  + " top/bottom",
    ];
    return truncateToWidth("  " + parts.join(dim("   ·   ")), width);
  }
}
