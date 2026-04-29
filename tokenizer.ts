import type { ContextState } from "./state.js";
import { estimateTokens } from "./state.js";

export interface TiktokenResult {
  systemPrompt: number;
  skills:       number;
  contextFiles: number;
  history:      number;
  toolResults:  number;
}

/**
 * Re-estimate all segment token counts using tiktoken (cl100k_base).
 * Falls back to char/4 if tiktoken is unavailable.
 */
export async function runTiktoken(state: ContextState): Promise<TiktokenResult> {
  try {
    // Dynamic import so startup doesn't pay the WASM cost
    const { get_encoding } = await import("tiktoken");
    const enc = get_encoding("cl100k_base");

    const count = (text: string) => enc.encode(text).length;

    // Compute base system prompt tokens from full text minus skills/context
    const fullSysTokens  = count(state.systemPrompt.text);
    const skillsTokens   = count(state.skills.text);
    const filesTokens    = count(state.contextFiles.text);
    const baseTokens     = Math.max(0, fullSysTokens - skillsTokens - filesTokens);

    const result: TiktokenResult = {
      systemPrompt: baseTokens,
      skills:       skillsTokens,
      contextFiles: filesTokens,
      history:      count(state.history.text),
      toolResults:  count(state.toolResults.text),
    };

    enc.free();
    return result;
  } catch {
    // Graceful fallback — char/4
    return {
      systemPrompt: estimateTokens(state.systemPrompt.text),
      skills:       estimateTokens(state.skills.text),
      contextFiles: estimateTokens(state.contextFiles.text),
      history:      estimateTokens(state.history.text),
      toolResults:  estimateTokens(state.toolResults.text),
    };
  }
}
