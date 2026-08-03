import { describe, expect, it } from "vitest";
import type { SessionUpdate } from "./types";
import {
  TOOL_OUTPUT_MAX_BYTES,
  TRANSCRIPT_WINDOW_SIZE,
  applySessionUpdate,
  buildUnifiedDiffLines,
  countLineStats,
  createStreamCursor,
  emptySessionChanges,
  extractToolDiffs,
  extractToolOutput,
  formatFilePatch,
  formatSessionPatch,
  listSessionChanges,
  mergeSessionChanges,
  parseDiffBlock,
  pushLocal,
  safeStringify,
  summarizeInput,
  summarizeSessionChanges,
  truncateToBytes,
  windowTranscript,
  type FileChange,
} from "./sessionUpdate";

function applyAll(
  updates: SessionUpdate[],
  skipUserEcho = false,
) {
  let items: ReturnType<typeof applySessionUpdate>["items"] = [];
  const cursor = createStreamCursor();
  cursor.skipUserEcho = skipUserEcho;
  for (const u of updates) {
    const r = applySessionUpdate(items, u, cursor);
    items = r.items;
  }
  return { items, cursor };
}

describe("truncateToBytes", () => {
  it("passes through short text", () => {
    const r = truncateToBytes("hello", 64);
    expect(r.truncated).toBe(false);
    expect(r.text).toBe("hello");
    expect(r.originalBytes).toBe(5);
  });

  it("truncates large ASCII at maxBytes", () => {
    const big = "a".repeat(TOOL_OUTPUT_MAX_BYTES + 1000);
    const r = truncateToBytes(big);
    expect(r.truncated).toBe(true);
    expect(r.originalBytes).toBe(TOOL_OUTPUT_MAX_BYTES + 1000);
    expect(r.text).toContain("[truncated:");
    expect(r.text).toContain(String(TOOL_OUTPUT_MAX_BYTES));
    // Marker is appended after the cut; cut itself is maxBytes of 'a'.
    const withoutMarker = r.text.split("\n… [truncated")[0];
    expect(new TextEncoder().encode(withoutMarker).length).toBe(
      TOOL_OUTPUT_MAX_BYTES,
    );
  });

  it("handles multi-byte UTF-8 without throwing", () => {
    // Each emoji is 4 UTF-8 bytes.
    const big = "😀".repeat(TOOL_OUTPUT_MAX_BYTES); // way over in bytes
    const r = truncateToBytes(big, 100);
    expect(r.truncated).toBe(true);
    expect(r.text.includes("\uFFFD")).toBe(false);
  });
});

describe("extractToolOutput", () => {
  it("prefers rawOutput string", () => {
    const r = extractToolOutput({ rawOutput: "out", content: [{ type: "text", text: "nope" }] });
    expect(r.text).toBe("out");
    expect(r.truncated).toBe(false);
  });

  it("truncates huge rawOutput", () => {
    const r = extractToolOutput({
      rawOutput: "x".repeat(TOOL_OUTPUT_MAX_BYTES + 50),
    });
    expect(r.truncated).toBe(true);
    expect(r.text).toContain("truncated");
  });

  it("pulls text from content-wrapped blocks", () => {
    const r = extractToolOutput({
      content: [
        { type: "content", content: { type: "text", text: "file body" } },
      ],
    });
    expect(r.text).toBe("file body");
  });
});

describe("summarizeInput", () => {
  it("summarizes objects", () => {
    expect(summarizeInput({ cmd: "ls" })).toContain("ls");
  });

  it("handles null", () => {
    expect(summarizeInput(null)).toBe("");
  });
});

describe("applySessionUpdate — chunks", () => {
  it("coalesces agent_message_chunk", () => {
    const { items } = applyAll([
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hello" },
      },
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: " world" },
      },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ role: "agent", text: "Hello world" });
  });

  it("coalesces thought separately from agent", () => {
    const { items } = applyAll([
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "think" },
      },
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "say" },
      },
    ]);
    expect(items.map((i) => i.role)).toEqual(["thought", "agent"]);
  });

  it("skips one user echo when skipUserEcho is set", () => {
    const { items } = applyAll(
      [
        {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "echo" },
        },
        {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "real" },
        },
      ],
      true,
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ role: "user", text: "real" });
  });
});

describe("applySessionUpdate — tool cards", () => {
  it("creates a tool card and merges updates by toolCallId", () => {
    const { items } = applyAll([
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc1",
        title: "Run ls",
        kind: "execute",
        status: "pending",
        rawInput: { command: "ls -la" },
        _meta: { "x.ai/tool": { name: "bash", kind: "execute" } },
      } as SessionUpdate,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc1",
        status: "completed",
        rawOutput: "total 0\n",
      } as SessionUpdate,
    ]);
    expect(items).toHaveLength(1);
    const tool = items[0];
    expect(tool.role).toBe("tool");
    if (tool.role !== "tool") return;
    expect(tool.tool.toolCallId).toBe("tc1");
    expect(tool.tool.name).toBe("bash");
    expect(tool.tool.kind).toBe("execute");
    expect(tool.tool.status).toBe("completed");
    expect(tool.tool.inputSummary).toContain("ls");
    expect(tool.tool.outputPreview).toContain("total 0");
    expect(tool.tool.truncated).toBe(false);
  });

  it("truncates large tool output on the card", () => {
    const { items } = applyAll([
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-big",
        title: "read",
        status: "in_progress",
      } as SessionUpdate,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-big",
        status: "completed",
        rawOutput: "Z".repeat(TOOL_OUTPUT_MAX_BYTES + 200),
      } as SessionUpdate,
    ]);
    const tool = items[0];
    expect(tool.role).toBe("tool");
    if (tool.role !== "tool") return;
    expect(tool.tool.truncated).toBe(true);
    expect(tool.tool.outputPreview).toContain("truncated");
  });

  it("creates a card from tool_call_update alone (late update)", () => {
    const { items } = applyAll([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "late",
        status: "failed",
        title: "late tool",
        rawOutput: "boom",
      } as SessionUpdate,
    ]);
    expect(items[0].role).toBe("tool");
    if (items[0].role !== "tool") return;
    expect(items[0].tool.status).toBe("failed");
    expect(items[0].tool.outputPreview).toBe("boom");
    expect(items[0].tool.diffs).toEqual([]);
  });

  it("parses type:diff content into structured tool.diffs", () => {
    const { items, cursor } = applyAll([
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-edit",
        title: "Edit file",
        kind: "edit",
        status: "completed",
        content: [
          {
            type: "diff",
            path: "src/server.rs",
            oldText: "fn main() {}\n",
            newText: "fn main() {\n  println!(\"hi\");\n}\n",
          },
        ],
      } as SessionUpdate,
    ]);
    expect(items).toHaveLength(1);
    const tool = items[0];
    expect(tool.role).toBe("tool");
    if (tool.role !== "tool") return;
    expect(tool.tool.diffs).toHaveLength(1);
    expect(tool.tool.diffs[0].path).toBe("src/server.rs");
    expect(tool.tool.diffs[0].added).toBeGreaterThan(0);
    expect(tool.tool.diffs[0].lines.length).toBeGreaterThan(0);
    expect(cursor.toolItemByCallId["tc-edit"]).toBeDefined();
  });
});

describe("diff parse + sessionChanges", () => {
  it("parseDiffBlock reads camelCase wire fields", () => {
    const d = parseDiffBlock({
      type: "diff",
      path: "a.ts",
      oldText: "a\n",
      newText: "a\nb\n",
    });
    expect(d).not.toBeNull();
    expect(d!.path).toBe("a.ts");
    expect(d!.added).toBe(1);
    expect(d!.removed).toBe(0);
  });

  it("countLineStats treats missing old as pure add", () => {
    expect(countLineStats(undefined, "x\ny\n")).toEqual({
      added: 2,
      removed: 0,
    });
  });

  it("mergeSessionChanges aggregates by path (last write wins)", () => {
    const d1 = extractToolDiffs([
      {
        type: "diff",
        path: "f.rs",
        oldText: "a\n",
        newText: "a\nb\n",
      },
    ]);
    let map = mergeSessionChanges(emptySessionChanges(), d1, "tc1");
    expect(map.size).toBe(1);
    expect(map.get("f.rs")?.status).toBe("M");
    expect(map.get("f.rs")?.toolCallId).toBe("tc1");

    const d2 = extractToolDiffs([
      {
        type: "diff",
        path: "f.rs",
        oldText: "a\nb\n",
        newText: "a\nb\nc\n",
      },
    ]);
    map = mergeSessionChanges(map, d2, "tc2");
    expect(map.size).toBe(1);
    expect(map.get("f.rs")?.toolCallId).toBe("tc2");
    expect(map.get("f.rs")?.added).toBe(1);
  });

  it("applySessionUpdate returns diffs for sessionChanges feed", () => {
    const cursor = createStreamCursor();
    const r = applySessionUpdate(
      [],
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "x",
        kind: "edit",
        content: [
          {
            type: "diff",
            path: "new.ts",
            newText: "export const x = 1;\n",
          },
        ],
      } as SessionUpdate,
      cursor,
    );
    expect(r.diffs).toBeDefined();
    expect(r.diffs![0].path).toBe("new.ts");
    // new file (no oldText) → only additions
    expect(r.diffs![0].removed).toBe(0);
    expect(r.diffs![0].added).toBeGreaterThan(0);
  });

  it("buildUnifiedDiffLines is uncapped (full content for ChangesPanel)", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line-${i}`).join("\n");
    const out = buildUnifiedDiffLines(undefined, lines + "\n");
    expect(out.length).toBe(200);
    expect(out.every((l) => l.startsWith("+"))).toBe(true);
  });

  it("formatFilePatch / formatSessionPatch emit unified headers", () => {
    const fc: FileChange = {
      path: "src/a.ts",
      status: "M",
      added: 1,
      removed: 1,
      oldText: "a\n",
      newText: "b\n",
      lines: ["-a", "+b"],
    };
    const patch = formatFilePatch(fc);
    expect(patch).toContain("--- a/src/a.ts");
    expect(patch).toContain("+++ b/src/a.ts");
    expect(patch).toContain("-a");
    expect(patch).toContain("+b");

    const add: FileChange = {
      path: "new.ts",
      status: "A",
      added: 1,
      removed: 0,
      newText: "x\n",
      lines: ["+x"],
    };
    const all = formatSessionPatch([add, fc]);
    expect(all).toContain("new.ts");
    expect(all).toContain("src/a.ts");
    // sorted by path: new.ts before src/a.ts
    expect(all.indexOf("new.ts")).toBeLessThan(all.indexOf("src/a.ts"));
  });

  it("summarizeSessionChanges + listSessionChanges for summary strip", () => {
    let map = emptySessionChanges();
    map = mergeSessionChanges(
      map,
      extractToolDiffs([
        { type: "diff", path: "z.ts", oldText: "a\n", newText: "a\nb\n" },
        { type: "diff", path: "a.ts", newText: "only\n" },
      ]),
      "t1",
    );
    const sum = summarizeSessionChanges(map);
    expect(sum.files).toBe(2);
    expect(sum.added).toBeGreaterThan(0);
    const list = listSessionChanges(map);
    expect(list.map((c) => c.path)).toEqual(["a.ts", "z.ts"]);
  });
});

describe("thought streaming flag", () => {
  it("marks thought streaming while chunks arrive, ends on agent message", () => {
    let items: ReturnType<typeof applySessionUpdate>["items"] = [];
    const cursor = createStreamCursor();
    let r = applySessionUpdate(
      items,
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "hmm" },
      },
      cursor,
    );
    items = r.items;
    expect(items[0]).toMatchObject({
      role: "thought",
      text: "hmm",
      streaming: true,
    });

    r = applySessionUpdate(
      items,
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "…" },
      },
      cursor,
    );
    items = r.items;
    expect(items[0]).toMatchObject({ streaming: true, text: "hmm…" });

    r = applySessionUpdate(
      items,
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "done" },
      },
      cursor,
    );
    items = r.items;
    expect(items[0]).toMatchObject({ role: "thought", streaming: false });
    expect(items[1]).toMatchObject({ role: "agent", text: "done" });
  });
});

describe("applySessionUpdate — plan / mode / commands", () => {
  it("maps plan entries", () => {
    const { items } = applyAll([
      {
        sessionUpdate: "plan",
        entries: [
          { content: "Step 1", status: "completed", priority: "high" },
          { content: "Step 2", status: "pending", priority: "medium" },
        ],
      } as SessionUpdate,
    ]);
    expect(items[0].role).toBe("plan");
    if (items[0].role !== "plan") return;
    expect(items[0].entries).toHaveLength(2);
    expect(items[0].entries[0].content).toBe("Step 1");
  });

  it("maps available_commands_update", () => {
    const { items } = applyAll([
      {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "help" }, { name: "model" }],
      } as SessionUpdate,
    ]);
    expect(items[0].role).toBe("commands");
    if (items[0].role !== "commands") return;
    expect(items[0].commands).toEqual(["help", "model"]);
  });

  it("maps current_mode_update", () => {
    const { items } = applyAll([
      {
        sessionUpdate: "current_mode_update",
        currentModeId: "ask",
      } as SessionUpdate,
    ]);
    expect(items[0]).toMatchObject({ role: "mode", modeId: "ask" });
  });
});

describe("applySessionUpdate — unknown variants", () => {
  it("renders unsupported card without throwing", () => {
    const weird = {
      sessionUpdate: "tool_call_delta_chunk",
      toolCallId: "x",
      delta: "partial",
    } as SessionUpdate;
    const { items } = applyAll([weird]);
    expect(items).toHaveLength(1);
    expect(items[0].role).toBe("unsupported");
    if (items[0].role !== "unsupported") return;
    expect(items[0].sessionUpdate).toBe("tool_call_delta_chunk");
    expect(items[0].rawJson).toContain("tool_call_delta_chunk");
  });

  it("handles null / missing sessionUpdate", () => {
    const r1 = applySessionUpdate([], null as unknown as SessionUpdate, createStreamCursor());
    expect(r1.items[0].role).toBe("unsupported");

    const r2 = applySessionUpdate(
      [],
      { foo: 1 } as unknown as SessionUpdate,
      createStreamCursor(),
    );
    expect(r2.items[0].role).toBe("unsupported");
    if (r2.items[0].role === "unsupported") {
      expect(r2.items[0].sessionUpdate).toBe("<missing>");
    }
  });

  it("safeStringify survives circular-ish fallbacks", () => {
    expect(safeStringify({ a: 1 })).toBe('{"a":1}');
  });
});

describe("windowTranscript", () => {
  it("shows all when under window", () => {
    let items: ReturnType<typeof applySessionUpdate>["items"] = [];
    for (let i = 0; i < 10; i++) {
      const r = pushLocal(items, { role: "system", text: `m${i}` });
      items = r.items;
    }
    const w = windowTranscript(items, { windowSize: 20 });
    expect(w.hiddenCount).toBe(0);
    expect(w.visible).toHaveLength(10);
  });

  it("tails to windowSize when longer", () => {
    let items: ReturnType<typeof applySessionUpdate>["items"] = [];
    for (let i = 0; i < TRANSCRIPT_WINDOW_SIZE + 15; i++) {
      const r = pushLocal(items, { role: "system", text: `m${i}` });
      items = r.items;
    }
    const w = windowTranscript(items);
    expect(w.hiddenCount).toBe(15);
    expect(w.visible).toHaveLength(TRANSCRIPT_WINDOW_SIZE);
    if (w.visible[0].role === "system") {
      expect(w.visible[0].text).toBe("m15");
    }
  });

  it("showAll reveals everything", () => {
    let items: ReturnType<typeof applySessionUpdate>["items"] = [];
    for (let i = 0; i < 200; i++) {
      const r = pushLocal(items, { role: "system", text: `m${i}` });
      items = r.items;
    }
    const w = windowTranscript(items, { showAll: true });
    expect(w.hiddenCount).toBe(0);
    expect(w.visible).toHaveLength(200);
  });
});
