import { describe, it, expect, beforeEach, vi } from "vitest";
import { mergeAnthropicBeta } from "open-sse/providers/shared.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { createErrorResult, unavailableResponse } from "open-sse/utils/error.js";

const betaFlags = (headers) => (headers["Anthropic-Beta"] || "").split(",").map((s) => s.trim()).filter(Boolean);

describe("mergeAnthropicBeta", () => {
  it("unions and dedupes comma lists, ignoring blanks", () => {
    expect(mergeAnthropicBeta("a,b", " b , c ,", undefined, "")).toBe("a,b,c");
  });
});

describe("DefaultExecutor.buildHeaders() forwards client anthropic-beta", () => {
  let DefaultExecutor;

  beforeEach(async () => {
    vi.resetModules();
    ({ DefaultExecutor } = await import("open-sse/executors/default.js"));
  });

  it("keeps unknown client flags alongside the pinned set on claude", () => {
    const executor = new DefaultExecutor("claude");
    const rawHeaders = { "anthropic-beta": "safeguards-2026-09-01,context-1m-2025-08-07" };
    const flags = betaFlags(executor.buildHeaders({ apiKey: "k", rawHeaders }, true, undefined, "claude-opus-5"));
    expect(flags).toContain("safeguards-2026-09-01");
    expect(flags).toContain("context-1m-2025-08-07");
    expect(flags).toContain("context-management-2025-06-27");
    expect(new Set(flags).size).toBe(flags.length);
  });

  it("forwards client flags on anthropic-compatible Claude models", () => {
    const executor = new DefaultExecutor("anthropic-compatible-custom");
    const creds = { apiKey: "k", rawHeaders: { "anthropic-beta": "safeguards-2026-09-01" }, providerSpecificData: { baseUrl: "https://gw.example.com/v1" } };
    const flags = betaFlags(executor.buildHeaders(creds, true, undefined, "claude-sonnet-5"));
    expect(flags).toContain("safeguards-2026-09-01");
    expect(flags).not.toContain("claude-code-20250219");
  });

  it("forwards client flags on the anthropic provider", () => {
    const executor = new DefaultExecutor("anthropic");
    const flags = betaFlags(executor.buildHeaders({ apiKey: "k", rawHeaders: { "anthropic-beta": "safeguards-2026-09-01" } }, true, undefined, "claude-sonnet-5"));
    expect(flags).toContain("safeguards-2026-09-01");
  });

  it.each(["claude", "anthropic", "anthropic-compatible-custom"])("preserves the Claude Code safeguards beta on %s", (provider) => {
    const executor = new DefaultExecutor(provider);
    const beta = "claude-code-20250219, dangerous-tool-use-2026-09-03,unknown-future-beta";
    const credentials = {
      apiKey: "test-key",
      rawHeaders: { "user-agent": "claude-cli/2.1.337", "anthropic-beta": beta },
      providerSpecificData: { baseUrl: "https://gateway.example/v1" },
    };
    const headers = executor.buildHeaders(credentials, true, undefined, "claude-opus-5-5", { safeguards: [{ type: "dangerous_tool_use", classifier_context: {} }] });
    expect(headers["Anthropic-Beta"]).toBe(beta);
    expect(headers["x-api-key"]).toBe("test-key");
  });

  it("adds the OAuth beta when the upstream credential requires it", () => {
    const executor = new DefaultExecutor("claude");
    const credentials = {
      accessToken: "sk-ant-oat-test",
      rawHeaders: { "user-agent": "claude-cli/2.1.337", "anthropic-beta": "dangerous-tool-use-2026-09-03" },
    };
    const headers = executor.buildHeaders(credentials, true, undefined, "claude-opus-5-5", { safeguards: [{ type: "dangerous_tool_use", classifier_context: {} }] });
    expect(betaFlags(headers)).toEqual(["dangerous-tool-use-2026-09-03", "oauth-2025-04-20"]);
  });

  it("preserves the classifier fallback marker while replacing OAuth account identity", () => {
    const executor = new DefaultExecutor("claude");
    const userId = JSON.stringify({
      device_id: "client-device", account_uuid: "client-account",
      session_id: "12345678-1234-4234-8234-123456789abc", fallback_check: 1,
    });
    const credentials = {
      accessToken: "sk-ant-oat-test", connectionId: "test-connection",
      rawHeaders: { "user-agent": "claude-cli/2.1.348", "anthropic-beta": "auto-mode-classifier-2026-07-16" },
    };
    const body = executor.transformRequest("claude-opus-5-5", {
      model: "claude-opus-5-5", metadata: { user_id: userId },
      messages: [{ role: "user", content: "hello" }],
    }, false, credentials);
    const identity = JSON.parse(body.metadata.user_id);
    expect(identity.fallback_check).toBe(1);
    expect(identity.session_id).toBe("12345678-1234-4234-8234-123456789abc");
    expect(identity.device_id).not.toBe("client-device");
    expect(identity.account_uuid).not.toBe("client-account");
    expect(betaFlags(executor.buildHeaders(credentials, false, undefined, "claude-opus-5-5", body)))
      .toContain("auto-mode-classifier-2026-07-16");
  });
});

describe("upstream response header forwarding", () => {
  const upstream = new Headers({
    "retry-after": "12",
    "x-should-retry": "false",
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-reset": "1790000000",
    "set-cookie": "secret=1",
    "content-length": "99",
  });

  it("picks only retry and ratelimit headers", () => {
    expect(upstreamResponseHeaders(upstream)).toEqual({
      "retry-after": "12",
      "x-should-retry": "false",
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": "1790000000",
    });
    expect(upstreamResponseHeaders(undefined)).toEqual({});
  });

  it("attaches them to error results", () => {
    const { response } = createErrorResult(429, "limited", undefined, upstreamResponseHeaders(upstream));
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("anthropic-ratelimit-unified-status")).toBe("rejected");
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("keeps the gateway retry-after on all-accounts-limited responses", () => {
    const retryAt = new Date(Date.now() + 30000).toISOString();
    const res = unavailableResponse(503, "busy", retryAt, "30s", upstreamResponseHeaders(upstream));
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(20);
    expect(res.headers.get("anthropic-ratelimit-unified-reset")).toBe("1790000000");
  });
});
