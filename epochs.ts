import type { ContextState, SegmentState } from "./state.js";

export type EpochTrigger = "manual" | "compaction";

export interface EpochSegment {
  tokens:  number;
  details: string[];
}

export interface EpochSnapshot {
  label:         string;
  timestamp:     number;
  trigger:       EpochTrigger;
  systemPrompt:  EpochSegment;
  skills:        EpochSegment;
  contextFiles:  EpochSegment;
  history:       EpochSegment;
  toolResults:   EpochSegment;
  totalReal:     number | null;
  contextWindow: number;
  modelId:       string;
}

function segToEpoch(s: SegmentState): EpochSegment {
  return { tokens: s.tokens, details: [...s.details] };
}

export function snapshotFromState(
  state: ContextState,
  label: string,
  trigger: EpochTrigger,
): EpochSnapshot {
  return {
    label,
    timestamp:    Date.now(),
    trigger,
    systemPrompt: segToEpoch(state.systemPrompt),
    skills:       segToEpoch(state.skills),
    contextFiles: segToEpoch(state.contextFiles),
    history:      segToEpoch(state.history),
    toolResults:  segToEpoch(state.toolResults),
    totalReal:    state.totalReal,
    contextWindow: state.contextWindow,
    modelId:      state.modelId,
  };
}

export function epochLabel(timestamp: number, trigger: EpochTrigger, label: string): string {
  const d = new Date(timestamp);
  const time = `${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}`;
  const icon = trigger === "compaction" ? "⚡" : "📸";
  return `${icon} ${label}  ${time}`;
}
