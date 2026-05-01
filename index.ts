import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { createInitialState, updateStaticSegments, updateHistoryAndTools, captureFromPayload, formatTokens } from "./state.js";
import { snapshotFromState } from "./epochs.js";
import type { EpochSnapshot } from "./epochs.js";
import { renderFooter } from "./footer.js";
import { ContextOverlay } from "./overlay.js";
import { CallRingBuffer } from "./calls.js";
import type { CallEntry } from "./calls.js";
import { CallsOverlay } from "./calls-overlay.js";
import type { EditorRequest } from "./calls-overlay.js";

const CUSTOM_TYPE  = "context-viz-epoch";
const STATIC_TYPE  = "context-viz-static";
const THROTTLE_MS  = 500;

export default function contextViz(pi: ExtensionAPI) {
  const state  = createInitialState();
  const epochs: EpochSnapshot[] = [];
  let footerTui: { requestRender(): void } | null = null;
  let lastPersistedStatic = ""; // JSON snapshot to avoid redundant writes

  // ── Call ring buffer ───────────────────────────────────────────────────────
  const calls = new CallRingBuffer();
  let pendingCall: { callNum: number; timestamp: number; model: string; request: unknown } | null = null;
  let pendingContent: unknown[] = []; // accumulates message_update content blocks

  function requestRender() {
    footerTui?.requestRender();
  }

  // ── Session start: restore epochs + set up footer ──────────────────────────
  pi.on("session_start", async (_event, ctx) => {
    // Restore saved epochs
    epochs.length = 0;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && (entry as any).customType === CUSTOM_TYPE) {
        epochs.push((entry as any).data as EpochSnapshot);
      }
      // Restore last known static segments (systemPrompt/skills/contextFiles)
      if (entry.type === "custom" && (entry as any).customType === STATIC_TYPE) {
        const d = (entry as any).data as any;
        if (d?.systemPrompt) {
          state.systemPrompt.tokens  = d.systemPrompt.tokens;
          state.systemPrompt.details = d.systemPrompt.details;
        }
        if (d?.skills) {
          state.skills.tokens  = d.skills.tokens;
          state.skills.details = d.skills.details;
        }
        if (d?.contextFiles) {
          state.contextFiles.tokens  = d.contextFiles.tokens;
          state.contextFiles.details = d.contextFiles.details;
        }
      }
    }

    // Sync model info
    if (ctx.model) {
      state.contextWindow = ctx.model.contextWindow;
      state.modelId       = ctx.model.id;
    }

    // Seed state immediately from existing session branch
    const branch = ctx.sessionManager.getBranch();
    updateHistoryAndTools(state, branch);

    // Seed totalReal from the last assistant message in the branch
    for (const entry of branch) {
      const msg = (entry as any).message;
      if (msg?.role === "assistant" && msg?.usage?.input) {
        state.totalReal = msg.usage.input;
        break; // getBranch returns newest-first, so first hit is the latest
      }
    }

    if (!ctx.hasUI) return;

    ctx.ui.setFooter((tui, _theme, footerData) => {
      footerTui = tui;
      const unsub = footerData.onBranchChange(() => {
        updateHistoryAndTools(state, ctx.sessionManager.getBranch());
        tui.requestRender();
      });
      return {
        dispose() { footerTui = null; unsub(); },
        invalidate() {},
        render(width: number): string[] {
          return renderFooter(width, state);
        },
      };
    });
  });

  // ── Model change ───────────────────────────────────────────────────────────
  pi.on("model_select", async (event, _ctx) => {
    state.contextWindow = event.model.contextWindow;
    state.modelId       = event.model.id;
    requestRender();
  });

  // ── Before each agent turn: update static segments ────────────────────────
  pi.on("before_agent_start", async (event, ctx) => {
    updateStaticSegments(state, event.systemPrompt, event.systemPromptOptions);
    updateHistoryAndTools(state, ctx.sessionManager.getBranch());
    state.isStreaming = false;

    // Persist static segments so they survive /reload and session restore
    const snapshot = JSON.stringify({
      systemPrompt: { tokens: state.systemPrompt.tokens, details: state.systemPrompt.details },
      skills:       { tokens: state.skills.tokens,       details: state.skills.details },
      contextFiles: { tokens: state.contextFiles.tokens, details: state.contextFiles.details },
    });
    if (snapshot !== lastPersistedStatic) {
      pi.appendEntry(STATIC_TYPE, JSON.parse(snapshot));
      lastPersistedStatic = snapshot;
    }

    requestRender();
  });

  // ── Capture exact payload before every API call ────────────────────────
  pi.on("before_provider_request", (event, _ctx) => {
    const payload = (event as any).payload;

    // Finalize the previous pending call (intermediate tool-call round-trip)
    if (pendingCall) {
      const entry: CallEntry = {
        ...pendingCall,
        response: pendingContent.length > 0
          ? { role: "assistant", content: pendingContent }
          : null,
        tools: (pendingContent as any[])
          .filter((b: any) => b.type === "tool_use")
          .map((b: any) => b.name as string),
        inputTokens:  null,
        outputTokens: null,
      };
      calls.push(entry);
      pendingContent = [];
    }

    // Start a new pending call
    pendingCall = {
      callNum:   calls.allocCallNum(),
      timestamp: Date.now(),
      model:     state.modelId,
      request:   payload,
    };

    captureFromPayload(state, payload);
    requestRender();
  });

  // ── Turn start ────────────────────────────────────────────────────────────
  pi.on("turn_start", async (_event, _ctx) => {
    state.isStreaming = true;
    state.liveMessage.tokens = 0;
    state.liveMessage.text   = "";
    requestRender();
  });

  // ── Live streaming update (throttled) ─────────────────────────────────────
  pi.on("message_update", async (event, _ctx) => {
    const msg = event.message as any;

    // Always track latest content for call ring buffer (unthrottled)
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      pendingContent = msg.content;
    }

    // Throttled footer update
    if (!state.isStreaming) return;
    const now = Date.now();
    if (now - state.lastThrottle < THROTTLE_MS) return;
    state.lastThrottle = now;

    if (msg.role === "assistant") {
      const text = (msg.content as any[])
        .filter((c: any) => c.type === "text")
        .map((c: any) => c.text as string)
        .join("");
      state.liveMessage.tokens = Math.ceil(text.length / 4);
      state.liveMessage.text   = text;
      requestRender();
    }
  });

  // ── Turn end: finalize last call + grab real token count ─────────────────────
  pi.on("turn_end", async (event, ctx) => {
    const msg = event.message as any;

    // Finalize the last pending call with full response + usage
    if (pendingCall) {
      const content = (msg.content ?? pendingContent) as any[];
      const entry: CallEntry = {
        ...pendingCall,
        response: {
          role:    "assistant",
          content,
          usage:   msg.usage ?? null,
        },
        tools: content
          .filter((b: any) => b.type === "tool_use")
          .map((b: any) => b.name as string),
        inputTokens:  msg.usage?.input  ?? null,
        outputTokens: msg.usage?.output ?? null,
      };
      calls.push(entry);
      pendingCall    = null;
      pendingContent = [];
    }

    if (msg?.usage?.input) state.totalReal = msg.usage.input;
    state.isStreaming        = false;
    state.liveMessage.tokens = 0;
    state.liveMessage.text   = "";
    state.turnCount++;
    updateHistoryAndTools(state, ctx.sessionManager.getBranch());
    requestRender();
  });

  // ── Compaction: auto-save epoch ────────────────────────────────────────────
  pi.on("session_compact", async (event, ctx) => {
    const entry = (event as any).compactionEntry as any;
    const before = entry?.tokensBefore ?? state.totalReal ?? 0;
    const label  = `Compacted (${formatTokens(before)})`;
    const snap   = snapshotFromState(state, label, "compaction");
    epochs.push(snap);
    pi.appendEntry(CUSTOM_TYPE, snap);
    ctx.ui.notify(`⚡ Context compacted: ${formatTokens(before)} → ${formatTokens(state.totalReal ?? 0)}`, "info");
    requestRender();
  });

  // ── /context-calls command: open API call inspector ──────────────────────────
  pi.registerCommand("context-calls", {
    description: "Browse the last 10 raw API calls (request + response JSON)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("context-calls requires interactive mode", "warning");
        return;
      }
      const result = await ctx.ui.custom<EditorRequest | undefined>(
        (tui, _theme, _kb, done) => new CallsOverlay(tui, calls, done),
      );
      if (result) {
        const { spawnSync } = await import("node:child_process");
        const editor = process.env.EDITOR || "vim";
        spawnSync(editor, ["-O", result.requestFile, result.responseFile], { stdio: "inherit" });
      }
    },
  });

  // ── /context command: open overlay ────────────────────────────────────────
  pi.registerCommand("context", {
    description: "Show context window breakdown overlay",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("Context overlay requires interactive mode", "warning");
        return;
      }
      await ctx.ui.custom<undefined>(
        (tui, _theme, _kb, done) => new ContextOverlay(tui, state, epochs, done),
      );
    },
  });

  // ── /context-snapshot command ──────────────────────────────────────────────
  pi.registerCommand("context-snapshot", {
    description: "Save a context snapshot (epoch) — /context-snapshot [label]",
    handler: async (args, ctx) => {
      const label = args?.trim() || `Turn ${state.turnCount}`;
      const snap  = snapshotFromState(state, label, "manual");
      epochs.push(snap);
      pi.appendEntry(CUSTOM_TYPE, snap);
      ctx.ui.notify(`📸 Context snapshot saved: "${label}"`, "success");
    },
  });
}
