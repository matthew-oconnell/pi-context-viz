# pi-context-viz

A [pi](https://pi.dev) extension that visualizes your LLM context window in real time — showing exactly how tokens are distributed across each segment of every API call.

## What it does

**Footer (always visible):** Replaces pi's default footer with a two-line bar showing a proportional color-coded breakdown of your context window and a legend with token counts.

**Overlay (`/context`):** Full-screen panel showing each segment as a proportional-height box with a scrollable summary of its contents. Supports epoch snapshots for comparing context state across time.

### Segments tracked

| Segment | What it contains |
|---|---|
| System Prompt | Base pi instructions (excluding skills and context files) |
| Skills | Any pi skills loaded for the session |
| Context Files | Files injected via pi's context system |
| History | All user and assistant messages sent in this API call |
| Tool Results | Tool call outputs included in the context |
| Free | Remaining token budget |

Token counts come from the **actual provider payload** (`before_provider_request`), not from session-entry reconstruction. What you see is what was sent.

### Commands

| Command | Description |
|---|---|
| `/context` | Open the context overlay |
| `/context-snapshot [label]` | Save the current context state as a named epoch |

### Overlay keybindings

| Key | Action |
|---|---|
| `←` | Step back in time (enter/advance epoch compare mode) |
| `→` | Step forward in time (return toward current) |
| `r` | Recompute all estimates using tiktoken (exact counts) |
| `Esc` | Close overlay |

The overlay shows a single panel by default. Pressing `←` enters a two-panel side-by-side comparison between the current state and the most recent epoch snapshot. Continue pressing `←` to slide the comparison window further back in time.

---

## Installation

This is a pi extension. You need [pi](https://github.com/badlogic/pi-mono) installed first.

```bash
# Clone into pi's extensions directory
cd ~/.pi/agent/extensions
git clone https://github.com/matthew-oconnell/pi-context-viz

# Install dependencies (tiktoken for exact token counts)
cd pi-context-viz
npm install
```

Then start or restart pi. The footer will appear automatically. Use `/context` to open the overlay.

> **Note:** pi uses [jiti](https://github.com/unjs/jiti) to run TypeScript extensions directly — no build step needed.

### Manual symlink (if you cloned elsewhere)

```bash
ln -s /path/to/pi-context-viz ~/.pi/agent/extensions/pi-context-viz
```

---

## How epochs work

An **epoch** is a snapshot of the full context state at a point in time.

- **Automatic:** An epoch is saved whenever the session is compacted.
- **Manual:** Run `/context-snapshot` (optionally with a label) to save one at any time.

Epochs are stored in the session file and restored when you resume a session, so you can compare context state across different points in a long conversation.

---

## Files

```
index.ts       — Extension entry point, event wiring, command registration
state.ts       — ContextState, segment extraction, payload parsing
epochs.ts      — EpochSnapshot type, snapshot creation
footer.ts      — Two-line footer renderer
overlay.ts     — Full-screen overlay, epoch carousel, compare mode
tokenizer.ts   — Async tiktoken recompute (cl100k_base)
palette.ts     — Synthwave color palette, ANSI helpers
```

---

## Requirements

- [pi coding agent](https://pi.dev)
- Node.js 18+
- `tiktoken` npm package (installed via `npm install`)
