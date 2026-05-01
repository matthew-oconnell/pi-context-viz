export interface CallEntry {
  callNum:     number;   // sequential call number (for display)
  timestamp:   number;   // Date.now()
  model:       string;
  request:     unknown;  // exact payload from before_provider_request
  response:    unknown;  // reconstructed response object (null if never received)
  tools:       string[]; // tool names extracted from response content blocks
  inputTokens: number | null;
  outputTokens: number | null;
}

const MAX_CALLS = 10;

export class CallRingBuffer {
  private buf:     CallEntry[] = [];
  private nextNum: number      = 0;

  allocCallNum(): number { return ++this.nextNum; }

  push(entry: CallEntry): void {
    this.buf.push(entry);
    if (this.buf.length > MAX_CALLS) this.buf.shift();
  }

  getAll(): readonly CallEntry[] { return this.buf; }
  get length(): number           { return this.buf.length; }
}
