import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Neatlogs } from "../../src/browser.js";

// Capture fetch calls without hitting the network.
let calls: Array<{ url: string; init: any }>;

beforeEach(() => {
  calls = [];
  // @ts-expect-error - install a fake fetch
  globalThis.fetch = vi.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, trace_id: "abc123", spans: 1 }),
      text: async () => "",
    } as any;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function bodyOf(i = 0): any {
  return JSON.parse(calls[i].init.body);
}

describe("Neatlogs browser SDK — construction", () => {
  it("requires an apiKey", () => {
    // @ts-expect-error intentionally missing
    expect(() => new Neatlogs({})).toThrow(/apiKey/);
  });

  it("defaults the endpoint to ingest and posts to /v1/trace with bearer auth", async () => {
    const nl = new Neatlogs({ apiKey: "nl_test" });
    await nl.trackAI({ name: "chat", input: "hi", output: "yo" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://ingest.neatlogs.com/v1/trace");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers.Authorization).toBe("Bearer nl_test");
    expect(calls[0].init.headers["Content-Type"]).toBe("application/json");
  });

  it("honors a custom endpoint (using its origin)", async () => {
    const nl = new Neatlogs({ apiKey: "k", endpoint: "http://localhost:4100/v1/traces" });
    await nl.trackAI({ name: "x" });
    expect(calls[0].url).toBe("http://localhost:4100/v1/trace");
  });

  it("throws on a malformed endpoint instead of silently falling back to prod ingest", () => {
    expect(() => new Neatlogs({ apiKey: "k", endpoint: "http://bad host:99999x" })).toThrow(
      /invalid endpoint/,
    );
    expect(() => new Neatlogs({ apiKey: "k", endpoint: "not a url" })).toThrow(/invalid endpoint/);
    // and nothing was sent anywhere
    expect(calls).toHaveLength(0);
  });
});

describe("Neatlogs browser SDK — trackAI", () => {
  it("sends a one-span trace with kind LLM by default + model/tokens", async () => {
    const nl = new Neatlogs({ apiKey: "k" });
    const res = await nl.trackAI({
      name: "chat",
      model: "gpt-4o",
      input: "q",
      output: "a",
      tokens: { prompt: 10, completion: 5 },
    });
    const body = bodyOf();
    expect(body.name).toBe("chat");
    expect(body.kind).toBe("LLM");
    expect(body.model).toBe("gpt-4o");
    expect(body.tokens).toEqual({ prompt: 10, completion: 5 });
    expect(res).toEqual({ ok: true, trace_id: "abc123", spans: 1 });
  });
});

describe("Neatlogs browser SDK — trace (nested)", () => {
  it("sends the full nested tree verbatim (backend builds the hierarchy)", async () => {
    const nl = new Neatlogs({ apiKey: "k" });
    await nl.trace({
      name: "support-chat",
      children: [
        { name: "retrieve", query: "reset", documents: ["d1"] },
        { name: "answer", model: "gpt-4o", input: "ctx", output: "ans" },
      ],
    });
    const body = bodyOf();
    expect(body.name).toBe("support-chat");
    expect(body.children).toHaveLength(2);
    expect(body.children[0].name).toBe("retrieve");
    expect(body.children[1].model).toBe("gpt-4o");
  });
});

describe("Neatlogs browser SDK — project (for write keys)", () => {
  it("injects the configured project into the trace root", async () => {
    const nl = new Neatlogs({ apiKey: "nlw_test", project: "My App" });
    await nl.trackAI({ name: "chat", input: "hi", output: "yo" });
    expect(bodyOf().project).toBe("My App");
  });

  it("a project on the call wins over the constructor default", async () => {
    const nl = new Neatlogs({ apiKey: "nlw_test", project: "Default" });
    await nl.trace({ name: "t", project: "Override" } as any);
    expect(bodyOf().project).toBe("Override");
  });

  it("omits project when none configured (full project key case)", async () => {
    const nl = new Neatlogs({ apiKey: "proj_key" });
    await nl.trackAI({ name: "chat" });
    expect(bodyOf().project).toBeUndefined();
  });
});

describe("Neatlogs browser SDK — canonical attributes + kinds", () => {
  it("forwards arbitrary canonical neatlogs.* attributes on trackAI", async () => {
    const nl = new Neatlogs({ apiKey: "k" });
    await nl.trackAI({
      name: "gen",
      model: "gpt-4o",
      attributes: {
        "neatlogs.llm.temperature": 0.7,
        "neatlogs.llm.top_p": 0.9,
      },
    });
    const body = bodyOf();
    expect(body.attributes["neatlogs.llm.temperature"]).toBe(0.7);
    expect(body.attributes["neatlogs.llm.top_p"]).toBe(0.9);
  });

  it("supports extended semantic kinds but rejects HTTP before transport", async () => {
    const onError = vi.fn();
    const nl = new Neatlogs({ apiKey: "k", onError });
    const semantic = await nl.trace({
      name: "root",
      children: [
        { name: "vs", kind: "VECTOR_STORE", input: "q" },
        { name: "ev", kind: "EVALUATOR", attributes: { "neatlogs.evaluator.input": "x" } },
      ],
    });
    const body = bodyOf();
    expect(semantic.ok).toBe(true);
    expect(body.children.map((c: any) => c.kind)).toEqual(["VECTOR_STORE", "EVALUATOR"]);

    const rejected = await nl.trace({
      name: "bad-root",
      children: [{ name: "transport", kind: "HTTP", input: "GET /x" }],
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("root.children[0]");
    expect(calls).toHaveLength(1);
    expect(onError).toHaveBeenCalledOnce();
  });
});

describe("Neatlogs browser SDK — startTrace/finish (streaming)", () => {
  it("sends nothing until finish(), then posts merged input+output with timestamps", async () => {
    const nl = new Neatlogs({ apiKey: "k" });
    const t = nl.startTrace({ name: "chat", model: "gpt-4o", input: "q" });
    expect(calls).toHaveLength(0); // nothing sent yet
    await t.finish({ output: "final answer", tokens: { prompt: 3, completion: 9 } });
    expect(calls).toHaveLength(1);
    const body = bodyOf();
    expect(body.name).toBe("chat");
    expect(body.input).toBe("q");
    expect(body.output).toBe("final answer");
    expect(body.kind).toBe("LLM");
    expect(typeof body.start).toBe("string");
    expect(typeof body.end).toBe("string");
    expect(body.trace_id).toBeUndefined();
    expect(body.span_id).toBeUndefined();
  });

  it("exposes traceparent before the request and sends the same IDs on finish", async () => {
    const nl = new Neatlogs({ apiKey: "k" });
    const turn = nl.startTrace({ name: "chat" }, { distributed: true });
    expect(calls).toHaveLength(0);
    expect(turn.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(turn.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(turn.traceparent).toBe(`00-${turn.traceId}-${turn.spanId}-01`);
    vi.mocked(globalThis.fetch).mockImplementationOnce(async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ trace_id: turn.traceId, span_id: turn.spanId, spans: 1 }));
    });
    expect(await turn.finish({ output: "converted" })).toEqual({ ok: true, trace_id: turn.traceId, span_id: turn.spanId, spans: 1 });
    expect(bodyOf()).toMatchObject({ trace_id: turn.traceId, span_id: turn.spanId, output: "converted" });
  });

  it("sends the child steps and failure recorded before finish", async () => {
    const nl = new Neatlogs({ apiKey: "k" });
    const turn = nl.startTrace({ name: "chat", kind: "WORKFLOW", input: "q" }, { distributed: true });
    vi.mocked(globalThis.fetch).mockImplementationOnce(async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ trace_id: turn.traceId, span_id: turn.spanId, spans: 2 }));
    });
    await turn.finish({
      status: "ERROR", error: "socket closed",
      children: [{ name: "socket_send", kind: "CHAIN", status: "ERROR", error: "socket closed" }],
      logs: [{ level: "error", message: "socket closed" }],
    });
    expect(bodyOf()).toMatchObject({
      kind: "WORKFLOW", status: "ERROR", error: "socket closed",
      children: [{ name: "socket_send", status: "ERROR" }],
      logs: [{ level: "error", message: "socket closed" }],
    });
  });

  it("reports an ingest endpoint that assigns a different trace ID", async () => {
    const onError = vi.fn();
    const nl = new Neatlogs({ apiKey: "k", onError });
    const turn = nl.startTrace({ name: "chat" }, { distributed: true });
    expect(await turn.finish()).toMatchObject({ ok: false, error: expect.stringContaining("did not preserve") });
    expect(onError).toHaveBeenCalledOnce();
  });

  it("reports an ingest endpoint that preserves the trace but changes the parent span", async () => {
    const nl = new Neatlogs({ apiKey: "k", onError: vi.fn() });
    const turn = nl.startTrace({ name: "chat" }, { distributed: true });
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response(JSON.stringify({ trace_id: turn.traceId, spans: 1 })));
    expect(await turn.finish()).toMatchObject({ ok: false, error: expect.stringContaining("did not preserve") });
  });
});

describe("Neatlogs browser SDK — resilience", () => {
  it("never throws on a transport error; routes to onError and returns ok:false", async () => {
    const onError = vi.fn();
    // @ts-expect-error force a rejection
    globalThis.fetch = vi.fn(async () => {
      throw new Error("network down");
    });
    const nl = new Neatlogs({ apiKey: "k", onError, retries: 0 });
    const res = await nl.trackAI({ name: "x" });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/network down/);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("enabled:false validates but sends nothing", async () => {
    const nl = new Neatlogs({ apiKey: "k", enabled: false });
    const res = await nl.trackAI({ name: "x" });
    expect(res).toEqual({ ok: true });
    expect(calls).toHaveLength(0);
  });
});

describe("Neatlogs browser SDK — retries", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function okResponse() {
    return new Response(JSON.stringify({ trace_id: "abc123", spans: 1 }));
  }

  function echoIds(turn: { traceId: string; spanId: string }) {
    return new Response(JSON.stringify({ trace_id: turn.traceId, span_id: turn.spanId, spans: 1 }));
  }

  it("retries a distributed trace after a network failure", async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const turn = new Neatlogs({ apiKey: "k", onError }).startTrace({ name: "chat" }, { distributed: true });
    vi.mocked(globalThis.fetch)
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(echoIds(turn));
    const pending = turn.finish();
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ ok: true, trace_id: turn.traceId });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it("retries a distributed trace after a server error, but not a trace without its own IDs", async () => {
    vi.useFakeTimers();
    const turn = new Neatlogs({ apiKey: "k" }).startTrace({ name: "chat" }, { distributed: true });
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response("oops", { status: 500 }))
      .mockResolvedValueOnce(echoIds(turn));
    const pending = turn.finish();
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ ok: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);

    vi.mocked(globalThis.fetch).mockClear().mockResolvedValueOnce(new Response("oops", { status: 500 }));
    expect(await new Neatlogs({ apiKey: "k", onError: vi.fn() }).trackAI({ name: "chat" })).toMatchObject({ ok: false });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry a trace without its own IDs when the write outcome is uncertain", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("uncertain", {
      status: 503, headers: { "X-Neatlogs-Error-Code": "WRITE_OUTCOME_UNCERTAIN" },
    }));
    expect(await new Neatlogs({ apiKey: "k", onError: vi.fn() }).trackAI({ name: "chat" })).toMatchObject({ ok: false });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("waits for Retry-After before retrying a busy reply", async () => {
    vi.useFakeTimers();
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response("busy", { status: 503, headers: { "Retry-After": "2" } }))
      .mockResolvedValueOnce(okResponse());
    const pending = new Neatlogs({ apiKey: "k" }).trackAI({ name: "chat" });
    await vi.advanceTimersByTimeAsync(1999);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ ok: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it("does not retry a rejected key", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("bad key", { status: 401 }));
    const result = await new Neatlogs({ apiKey: "k", onError: vi.fn() }).trackAI({ name: "chat" });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("HTTP 401") });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("reports the failure once after the configured retries", async () => {
    vi.useFakeTimers();
    vi.mocked(globalThis.fetch).mockRejectedValue(new TypeError("Failed to fetch"));
    const onError = vi.fn();
    const pending = new Neatlogs({ apiKey: "k", onError, retries: 2 })
      .startTrace({ name: "chat" }, { distributed: true }).finish();
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ ok: false, error: "Failed to fetch" });
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledOnce();
  });
});

describe("Neatlogs browser SDK — response lost after ingest accepted the trace", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Stores and charges each upload like ingest, which dedupes an upload carrying its own
   * trace and root IDs, then drops the first response as a lost connection would.
   */
  function lossyIngest() {
    const stored: any[] = [];
    const receipts = new Set<string>();
    let responses = 0;
    globalThis.fetch = vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      const receipt = body.trace_id ? `${body.trace_id}:${body.span_id}` : undefined;
      if (!receipt || !receipts.has(receipt)) {
        if (receipt) receipts.add(receipt);
        stored.push(body);
      }
      responses += 1;
      if (responses === 1) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify({
        trace_id: body.trace_id ?? `generated-${stored.length}`, span_id: body.span_id, spans: 1,
      }));
    }) as any;
    return stored;
  }

  it("does not resend a trackAI trace, so it is stored and charged once", async () => {
    const stored = lossyIngest();
    const result = await new Neatlogs({ apiKey: "k", onError: vi.fn() }).trackAI({ name: "chat" });
    expect(result).toMatchObject({ ok: false, error: "Failed to fetch" });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(stored).toHaveLength(1);
  });

  it("does not resend a non-distributed startTrace, so it is stored and charged once", async () => {
    const stored = lossyIngest();
    const result = await new Neatlogs({ apiKey: "k", onError: vi.fn() }).startTrace({ name: "chat" }).finish();
    expect(result).toMatchObject({ ok: false });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(stored).toHaveLength(1);
  });

  it("resends exactly the first payload even if the app changes the trace while a retry waits", async () => {
    vi.useFakeTimers();
    lossyIngest();
    const children = [{ name: "socket_send", kind: "CHAIN" }];
    const logs = [{ level: "info", message: "sent" }];
    const turn = new Neatlogs({ apiKey: "k", onError: vi.fn() }).startTrace({ name: "chat" }, { distributed: true });
    const pending = turn.finish({ children, logs });
    children.push({ name: "late_step", kind: "CHAIN" });
    logs.push({ level: "error", message: "changed after send" });
    children[0].name = "renamed";
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ ok: true });
    const bodies = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) => (init as any).body);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(JSON.parse(bodies[0])).toMatchObject({ children: [{ name: "socket_send" }], logs: [{ message: "sent" }] });
  });

  it("resends a distributed trace with the same IDs, which ingest stores and charges once", async () => {
    vi.useFakeTimers();
    const stored = lossyIngest();
    const turn = new Neatlogs({ apiKey: "k", onError: vi.fn() }).startTrace({ name: "chat" }, { distributed: true });
    const pending = turn.finish();
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ ok: true, trace_id: turn.traceId, span_id: turn.spanId });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    const bodies = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) => (init as any).body);
    expect(bodies[1]).toBe(bodies[0]);
    expect(stored).toHaveLength(1);
  });
});
