import { describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute: mocks.execute }),
}));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(), logConvertedResponse: vi.fn(), logError: vi.fn(),
    appendProviderChunk: vi.fn(), appendConvertedChunk: vi.fn(),
  }),
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { DefaultExecutor } = await import("../../open-sse/executors/default.js");

const beta = "claude-code-20250219,dangerous-tool-use-2026-09-03,future-beta";
// Wire shapes documented by Claude Code's gateway guide and LiteLLM's auto-mode protocol examples.
const safeguards = [{ type: "dangerous_tool_use", classifier_context: { artifact_consent_holdback: false } }];
const verdicts = [{ type: "dangerous_tool_use", status: { type: "available", tool_uses: {
  toolu_test: { type: "evaluated", outcome: "not_flagged" },
  toolu_other: { type: "evaluated", outcome: "flagged" },
} } }];
const headers = { "user-agent": "claude-cli/2.1.337", "anthropic-beta": beta };

async function callGateway(upstream, stream) {
  const executor = new DefaultExecutor("claude");
  mocks.execute.mockImplementationOnce(async ({ model, body, stream: streaming, credentials }) => {
    const transformedBody = executor.transformRequest(model, body, streaming, credentials);
    const upstreamHeaders = executor.buildHeaders(credentials, streaming, undefined, model, transformedBody);
    expect(transformedBody.safeguards).toEqual(safeguards);
    expect(transformedBody.messages[0].content[0].id).toBe("toolu_previous");
    expect(transformedBody.messages[1].content[0].tool_use_id).toBe("toolu_previous");
    expect(upstreamHeaders["Anthropic-Beta"]).toBe(beta);
    return { response: upstream, url: "https://example.test/v1/messages", headers: upstreamHeaders, transformedBody };
  });
  const body = {
    model: "claude-opus-5-5", stream, max_tokens: 256,
    safeguards: structuredClone(safeguards),
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_previous", name: "read_ide", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_previous", content: "hello" }] },
    ],
  };
  return handleChatCore({
    body, modelInfo: { provider: "claude", model: "claude-opus-5-5" },
    credentials: { apiKey: "test-key", providerSpecificData: {} },
    sourceFormatOverride: "claude",
    clientRawRequest: { endpoint: "/v1/messages", headers, body },
    connectionId: "test", log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  });
}

describe("Claude Code auto-mode gateway", () => {
  it("forwards the safeguards request and unchanged streamed events, IDs and comments", async () => {
    const wire = [
      ": keep-alive\r\n\r\n",
      'event: content_block_start\r\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_test","name":"read_ide","input":{}}}\r\n\r\n',
      'event: content_block_start\r\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_other","name":"Bash","input":{}}}\r\n\r\n',
      `event: message_delta\r\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", safeguard_results: verdicts }, usage: { output_tokens: 5 } })}\r\n\r\n`,
      'event: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n',
    ].join("");
    const bytes = new TextEncoder().encode(wire);
    const upstream = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 17));
        controller.enqueue(bytes.slice(17));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });

    const result = await callGateway(upstream, true);
    expect(result.success).toBe(true);
    expect(await result.response.text()).toBe(wire);
  });

  it("returns non-streaming safeguard results, tool IDs and usage unchanged", async () => {
    const message = {
      id: "msg_test", type: "message", role: "assistant", model: "claude-opus-5-5",
      content: [
        { type: "tool_use", id: "toolu_test", name: "read_ide", input: {} },
        { type: "tool_use", id: "toolu_other", name: "Bash", input: {} },
      ],
      stop_reason: "tool_use", safeguard_results: verdicts,
      usage: { input_tokens: 10, output_tokens: 5, extra_upstream_field: 3 },
    };
    const result = await callGateway(new Response(JSON.stringify(message), {
      headers: { "content-type": "application/json" },
    }), false);
    expect(result.success).toBe(true);
    expect(await result.response.json()).toEqual(message);
  });

  it("preserves an empty server check on a response with no tool use", async () => {
    const message = {
      id: "msg_test", type: "message", role: "assistant", model: "claude-opus-5-5",
      content: [{ type: "text", text: "hello" }], stop_reason: "end_turn",
      safeguard_results: [{ type: "dangerous_tool_use", status: { type: "available", tool_uses: {} } }],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    const result = await callGateway(new Response(JSON.stringify(message), {
      headers: { "content-type": "application/json" },
    }), false);
    expect(await result.response.json()).toEqual(message);
  });
});
