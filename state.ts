import { readFileSync } from "node:fs";
import type { BuildSystemPromptOptions } from "@mariozechner/pi-coding-agent";

export interface SegmentState {
  tokens: number;
  text: string;      // raw text — for tiktoken recompute
  details: string[]; // summary lines shown in overlay boxes
}

export interface ContextState {
  systemPrompt: SegmentState;
  skills:       SegmentState;
  contextFiles: SegmentState;
  history:      SegmentState;
  toolResults:  SegmentState;
  liveMessage:  SegmentState;

  totalReal:     number | null; // usage.input from last assistant msg (authoritative)
  contextWindow: number;
  modelId:       string;
  isStreaming:   boolean;
  lastThrottle:  number;
  turnCount:     number;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function formatTokens(n: number): string {
  if (n < 1000) return `${n}`;
  if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n / 1000)}k`;
}

export function makeSegment(): SegmentState {
  return { tokens: 0, text: "", details: [] };
}

export function createInitialState(): ContextState {
  return {
    systemPrompt: makeSegment(),
    skills:       makeSegment(),
    contextFiles: makeSegment(),
    history:      makeSegment(),
    toolResults:  makeSegment(),
    liveMessage:  makeSegment(),
    totalReal:    null,
    contextWindow: 200000,
    modelId:      "unknown",
    isStreaming:  false,
    lastThrottle: 0,
    turnCount:    0,
  };
}

export function updateStaticSegments(
  state: ContextState,
  fullSystemPromptText: string,
  options: BuildSystemPromptOptions,
): void {
  // Skills — read file content since Skill type only has filePath
  const skills = options.skills ?? [];
  let skillsText = "";
  const skillDetails: string[] = [];
  for (const skill of skills) {
    try {
      const content = readFileSync(skill.filePath, "utf8");
      skillsText += content;
      skillDetails.push(`${skill.name}  ~${formatTokens(estimateTokens(content))}`);
    } catch {
      skillDetails.push(`${skill.name}  (unreadable)`);
    }
  }
  state.skills.text = skillsText;
  state.skills.tokens = estimateTokens(skillsText);
  state.skills.details = skillDetails;

  // Context files — content is already available
  const contextFiles = options.contextFiles ?? [];
  let contextText = "";
  const contextDetails: string[] = [];
  for (const file of contextFiles) {
    contextText += file.content;
    contextDetails.push(`${file.path}  ~${formatTokens(estimateTokens(file.content))}`);
  }
  state.contextFiles.text = contextText;
  state.contextFiles.tokens = estimateTokens(contextText);
  state.contextFiles.details = contextDetails;

  // System prompt base = full prompt minus skills and context files
  const fullTokens   = estimateTokens(fullSystemPromptText);
  const baseTokens   = Math.max(0, fullTokens - state.skills.tokens - state.contextFiles.tokens);
  state.systemPrompt.text   = fullSystemPromptText;
  state.systemPrompt.tokens = baseTokens;
  state.systemPrompt.details = [
    fullSystemPromptText.slice(0, 200).replace(/\n/g, " ") +
      (fullSystemPromptText.length > 200 ? "…" : ""),
  ];
}

export function updateHistoryAndTools(state: ContextState, branch: any[]): void {
  // Walk branch oldest-first
  const entries = [...branch].reverse();

  let historyText = "";
  const historyDetails: string[] = [];
  let toolText = "";
  const toolDetails: string[] = [];
  let turnIdx = 0;

  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const msg = entry.message as any;

    if (msg.role === "user") {
      turnIdx++;
      const content =
        typeof msg.content === "string"
          ? msg.content
          : (msg.content as any[])
              .filter((c: any) => c.type === "text")
              .map((c: any) => c.text as string)
              .join(" ");
      historyText += content;
      const preview = content.slice(0, 80).replace(/\n/g, " ").trim();
      historyDetails.push(`[${turnIdx}] ${preview}${content.length > 80 ? "\u2026" : ""}`);
    } else if (msg.role === "assistant") {
      const content = (msg.content as any[])
        .filter((c: any) => c.type === "text")
        .map((c: any) => c.text as string)
        .join(" ");
      historyText += content;
      const preview = content.slice(0, 72).replace(/\n/g, " ").trim();
      if (preview) {
        historyDetails.push(`    \u21b3 ${preview}${content.length > 72 ? "\u2026" : ""}`);
      }
    } else if (msg.role === "toolResult") {
      const content = (msg.content as any[])
        .filter((c: any) => c.type === "text")
        .map((c: any) => c.text as string)
        .join(" ");
      toolText += content;
      const preview = content.slice(0, 60).replace(/\n/g, " ");
      toolDetails.push(`[${msg.toolName}] ${preview}${content.length > 60 ? "…" : ""}`);
    }
  }

  state.history.text    = historyText;
  state.history.tokens  = estimateTokens(historyText);
  state.history.details = historyDetails;

  state.toolResults.text    = toolText;
  state.toolResults.tokens  = estimateTokens(toolText);
  state.toolResults.details = toolDetails;
}

// Distribute `total` chars proportionally across items, exact sum guaranteed
export function distributeChars(proportions: number[], total: number): number[] {
  const sum = proportions.reduce((a, b) => a + b, 0);
  if (sum === 0) {
    const r = proportions.map(() => 0);
    r[r.length - 1] = total;
    return r;
  }
  const raw    = proportions.map(p => (total * p) / sum);
  const floors = raw.map(Math.floor);
  const remainder = total - floors.reduce((a, b) => a + b, 0);
  const indexed = raw.map((r, i) => ({ i, frac: r - Math.floor(r) }));
  indexed.sort((a, b) => b.frac - a.frac);
  for (let j = 0; j < remainder; j++) floors[indexed[j]!.i]++;
  return floors;
}

// Compute proportional heights ensuring each gets at least minH lines and they sum to total
export function computeProportionalHeights(
  tokenCounts: number[],
  totalLines: number,
  minH = 3,
): number[] {
  const total = tokenCounts.reduce((a, b) => a + b, 0);
  if (total === 0) {
    const each = Math.max(minH, Math.floor(totalLines / tokenCounts.length));
    const heights = tokenCounts.map(() => each);
    // Adjust last to match total
    const s = heights.reduce((a, b) => a + b, 0);
    heights[heights.length - 1] += totalLines - s;
    return heights;
  }

  const raw = tokenCounts.map(t => Math.max(minH, Math.round((totalLines * t) / total)));
  // Scale down if over budget
  let s = raw.reduce((a, b) => a + b, 0);
  if (s > totalLines) {
    const excess = s - totalLines;
    // Trim from largest segments first
    const sorted = raw.map((h, i) => ({ i, h })).sort((a, b) => b.h - a.h);
    let remaining = excess;
    for (const { i } of sorted) {
      if (remaining <= 0) break;
      const trim = Math.min(remaining, raw[i]! - minH);
      raw[i]! -= trim;
      remaining -= trim;
    }
    s = raw.reduce((a, b) => a + b, 0);
  }
  // Give leftover to largest segment
  const diff = totalLines - raw.reduce((a, b) => a + b, 0);
  if (diff !== 0) {
    const maxIdx = raw.indexOf(Math.max(...raw));
    raw[maxIdx]! += diff;
  }
  return raw;
}

// ─────────────────────────────────────────────────────────────────────────────
// Payload-based segment extraction (before_provider_request)
// ─────────────────────────────────────────────────────────────────────────────

function extractText(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b: any) => {
      if (b.type === "text")        return b.text  ?? "";
      if (b.type === "tool_result") return extractText(b.content);
      return "";
    }).join(" ");
  }
  return "";
}

/**
 * Parse the raw provider payload and update state segments with exact text.
 * Works with both Anthropic and OpenAI message formats.
 * Skills/contextFiles breakdown is preserved from before_agent_start.
 */
export function captureFromPayload(state: ContextState, payload: any): void {
  // ── System prompt ────────────────────────────────────────────────────────
  let sysText = "";
  if (typeof payload.system === "string") {
    sysText = payload.system;
  } else if (Array.isArray(payload.system)) {
    sysText = payload.system.map((b: any) => b.text ?? "").join("");
  } else {
    // OpenAI: system message is first message with role "system"
    const sysMsg = (payload.messages ?? []).find((m: any) => m.role === "system");
    if (sysMsg) sysText = extractText(sysMsg.content);
  }

  if (sysText) {
    state.systemPrompt.text   = sysText;
    // Base tokens = full system prompt minus skills and context files
    const full  = estimateTokens(sysText);
    const minus = state.skills.tokens + state.contextFiles.tokens;
    state.systemPrompt.tokens = Math.max(0, full - minus);
  }

  // ── Messages ─────────────────────────────────────────────────────────────
  const messages: any[] = payload.messages ?? [];
  let histText = "";
  let toolText = "";
  const histDetails: string[] = [];
  const toolDetails: string[] = [];
  let turnIdx = 0;

  for (const msg of messages) {
    if (msg.role === "system") continue;

    if (msg.role === "user") {
      // Anthropic embeds tool results as user messages with tool_result content blocks
      const blocks: any[] = Array.isArray(msg.content) ? msg.content : [];
      const isToolResult = blocks.some((b: any) => b.type === "tool_result");

      if (isToolResult) {
        for (const block of blocks) {
          if (block.type !== "tool_result") continue;
          const text = extractText(block.content);
          toolText += text;
          const name = block.tool_use_id?.slice(-8) ?? "tool";
          toolDetails.push(`[${name}] ${text.slice(0, 72).replace(/\n/g, " ")}…`);
        }
      } else {
        turnIdx++;
        const text = extractText(msg.content);
        histText += text;
        const preview = text.slice(0, 80).replace(/\n/g, " ").trim();
        histDetails.push(`[${turnIdx}] ${preview}${text.length > 80 ? "\u2026" : ""}`);
      }

    } else if (msg.role === "assistant") {
      const text = extractText(msg.content);
      histText += text;
      const preview = text.slice(0, 72).replace(/\n/g, " ").trim();
      if (preview) histDetails.push(`    \u21b3 ${preview}${text.length > 72 ? "\u2026" : ""}`);

    } else if (msg.role === "tool") {
      // OpenAI tool result format
      const text = extractText(msg.content);
      toolText += text;
      const name = msg.tool_call_id?.slice(-8) ?? "tool";
      toolDetails.push(`[${name}] ${text.slice(0, 72).replace(/\n/g, " ")}…`);
    }
  }

  if (histText) {
    state.history.text    = histText;
    state.history.tokens  = estimateTokens(histText);
    state.history.details = histDetails;
  }

  if (toolText) {
    state.toolResults.text    = toolText;
    state.toolResults.tokens  = estimateTokens(toolText);
    state.toolResults.details = toolDetails;
  }
}
