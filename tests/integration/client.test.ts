import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import type { ExportResult } from "@opentelemetry/core";
import { ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import {
  InMemoryLogRecordExporter,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";

import { Client } from "../../src/core/client.js";
import { flushAll, flushAllDetailed } from "../../src/init.js";
import { trace } from "../../src/core/context.js";
import { _setOtelLogger, captureStdout, log } from "../../src/core/log.js";
import { wrapOpenAI } from "../../src/openai.js";
import { createAITelemetry } from "../../src/ai-sdk.js";
import { tracePiStream } from "../../src/pi-agent.js";

const clients: Client[] = [];

class RetainingSpanExporter implements SpanExporter {
  private readonly spans: ReadableSpan[] = [];

  export(
    spans: ReadableSpan[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    this.spans.push(...spans);
    resultCallback({ code: 0 });
  }

  getFinishedSpans(): ReadableSpan[] {
    return [...this.spans];
  }

  async shutdown(): Promise<void> {}
  async forceFlush(): Promise<void> {}
}

function makeClient(name: string, captureLogs = false) {
  const exporter = new RetainingSpanExporter();
  const client = new Client({
    apiKey: "unused",
    workflowName: name,
    captureLogs,
    spanExporter: exporter,
    flushInterval: 60,
  });
  clients.push(client);
  return { client, exporter };
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.shutdown()));
  vi.unstubAllEnvs();
});

describe("Client", () => {
  it.each([-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid sampleRate %s before creating a provider",
    (sampleRate) => {
      expect(
        () =>
          new Client({
            apiKey: "unused",
            workflowName: "invalid-sampling",
            sampleRate,
          }),
      ).toThrow("sampleRate must be a finite number between 0 and 1");
    },
  );

  it("samples complete traces at the provider instead of individual exports", async () => {
    const exporter = new RetainingSpanExporter();
    const client = new Client({
      apiKey: "unused",
      workflowName: "never-sampled",
      sampleRate: 0,
      spanExporter: exporter,
    });
    clients.push(client);

    await client.activate(() =>
      trace({ name: "unsampled-root", kind: "WORKFLOW" }, () => "done"),
    );
    await client.flush();

    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it("routes concurrent trace calls to independent providers", async () => {
    const first = makeClient("first");
    const second = makeClient("second");

    await Promise.all([
      first.client.activate(() =>
        trace({ name: "first-run", kind: "WORKFLOW" }, async () => "first"),
      ),
      second.client.activate(() =>
        trace({ name: "second-run", kind: "WORKFLOW" }, async () => "second"),
      ),
    ]);
    await Promise.all([first.client.flush(), second.client.flush()]);

    expect(
      first.exporter.getFinishedSpans().map((span) => span.name),
    ).toContain("first-run");
    expect(
      first.exporter.getFinishedSpans().map((span) => span.name),
    ).not.toContain("second-run");
    expect(
      second.exporter.getFinishedSpans().map((span) => span.name),
    ).toContain("second-run");
    expect(
      second.exporter.getFinishedSpans().map((span) => span.name),
    ).not.toContain("first-run");
  });

  it("flushAll drains every live Neatlogs Client", async () => {
    const first = makeClient("first-flush-all");
    const second = makeClient("second-flush-all");
    const firstFlush = vi.spyOn(first.client, "flush");
    const secondFlush = vi.spyOn(second.client, "flush");

    const result: Promise<boolean> = flushAll();
    await expect(result).resolves.toBe(true);

    expect(firstFlush).toHaveBeenCalledOnce();
    expect(secondFlush).toHaveBeenCalledOnce();
  });

  it("removes a shut down Client from flushAll", async () => {
    const entry = makeClient("closed-flush-all");
    const clientFlush = vi.spyOn(entry.client, "flush");
    await entry.client.shutdown();
    clientFlush.mockClear();

    await expect(flushAll()).resolves.toBe(true);

    expect(clientFlush).not.toHaveBeenCalled();
  });

  it("reports a per-client timeout without flushing foreign providers", async () => {
    const entry = makeClient("stuck-flush");
    const clientFlush = vi
      .spyOn(entry.client, "flush")
      .mockReturnValue(new Promise<boolean>(() => {}));

    const result = await flushAllDetailed(10);
    clientFlush.mockRestore();

    expect(result.success).toBe(false);
    expect(result.outcomes).toContainEqual(
      expect.objectContaining({
        pipeline: expect.stringContaining("stuck-flush"),
        success: false,
        timedOut: true,
      }),
    );
  });

  it("bounds shutdown when a custom exporter never settles", async () => {
    const exporter: SpanExporter = {
      export(_spans, callback) {
        callback({ code: 0 });
      },
      shutdown: () => new Promise<void>(() => {}),
      forceFlush: async () => {},
    };
    const client = new Client({
      apiKey: "unused",
      workflowName: "stuck-shutdown",
      spanExporter: exporter,
    });
    clients.push(client);

    await expect(client.shutdown("test", 10)).resolves.toBe(false);
    expect(client.isRunning()).toBe(false);
  });

  it("routes one shared provider wrapper at invocation time", async () => {
    const first = makeClient("first-project");
    const second = makeClient("second-project");
    const wrapped = wrapOpenAI({
      chat: {
        completions: {
          create: async () => ({
            choices: [{ message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        },
      },
    });

    await first.client.activate(() =>
      wrapped.chat.completions.create({ model: "gpt-test", messages: [] }),
    );
    await second.client.activate(() =>
      wrapped.chat.completions.create({ model: "gpt-test", messages: [] }),
    );
    await Promise.all([first.client.flush(), second.client.flush()]);

    const firstSpans = first.exporter.getFinishedSpans();
    const secondSpans = second.exporter.getFinishedSpans();
    expect(
      firstSpans.some((span) => span.name === "openai.chat.completions.create"),
    ).toBe(true);
    expect(
      secondSpans.some(
        (span) => span.name === "openai.chat.completions.create",
      ),
    ).toBe(true);
    const firstRoot = firstSpans.find((span) => span.parentSpanId === undefined);
    const secondRoot = secondSpans.find((span) => span.parentSpanId === undefined);
    expect(firstRoot?.name).toBe("openai.chat.completions.create");
    expect(secondRoot?.name).toBe("openai.chat.completions.create");
    expect(firstRoot?.resource.attributes["neatlogs.workflow_name"]).toBe(
      "first-project",
    );
    expect(secondRoot?.resource.attributes["neatlogs.workflow_name"]).toBe(
      "second-project",
    );
  });

  it("routes reusable telemetry and Pi wrappers at invocation time", async () => {
    const first = makeClient("first");
    const second = makeClient("second");
    const telemetry = createAITelemetry();
    const tracedStream = tracePiStream(() => ({
      result: async () => ({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        model: "gpt-test",
        provider: "test",
        usage: { input: 1, output: 1, totalTokens: 2 },
      }),
    }));

    for (const { client } of [first, second]) {
      await client.activate(async () => {
        telemetry.tracer.startSpan("ai-native").end();
        const stream = tracedStream(
          { id: "gpt-test", provider: "test" },
          { messages: [{ role: "user", content: "hello" }] },
        );
        await stream.result();
        await Promise.resolve();
      });
      await client.flush();
    }

    for (const entry of [first, second]) {
      const names = entry.exporter.getFinishedSpans().map((span) => span.name);
      expect(names).toContain("ai-native");
      expect(names).toContain("pi_agent.stream");
      expect(names).toContain("pi_agent.llm.gpt-test");
    }
  });

  it("routes structured logs to the active client", () => {
    const first = makeClient("first", true);
    const second = makeClient("second", true);
    const firstLogs = new InMemoryLogRecordExporter();
    const secondLogs = new InMemoryLogRecordExporter();
    first.client.logProvider!.addLogRecordProcessor(
      new SimpleLogRecordProcessor(firstLogs),
    );
    second.client.logProvider!.addLogRecordProcessor(
      new SimpleLogRecordProcessor(secondLogs),
    );

    first.client.activate(() => log("first message"));
    second.client.activate(() => log("second message"));

    expect(firstLogs.getFinishedLogRecords().map((item) => item.body)).toEqual([
      "first message",
    ]);
    expect(secondLogs.getFinishedLogRecords().map((item) => item.body)).toEqual(
      ["second message"],
    );
  });

  it("does not leak a log-disabled Client into the global project logger", () => {
    const { client } = makeClient("no-logs", false);
    const globalLogger = { emit: vi.fn() };
    _setOtelLogger(globalLogger, false);
    try {
      client.activate(() => log("must stay disabled"));
      expect(globalLogger.emit).not.toHaveBeenCalled();
    } finally {
      _setOtelLogger(null, false);
    }
  });

  it("keeps overlapping stdout capture scoped to each Client", async () => {
    const first = makeClient("first", true);
    const second = makeClient("second", true);
    const firstLogs = new InMemoryLogRecordExporter();
    const secondLogs = new InMemoryLogRecordExporter();
    first.client.logProvider!.addLogRecordProcessor(
      new SimpleLogRecordProcessor(firstLogs),
    );
    second.client.logProvider!.addLogRecordProcessor(
      new SimpleLogRecordProcessor(secondLogs),
    );

    await Promise.all([
      first.client.activate(() =>
        captureStdout(async () => {
          await Promise.resolve();
          console.log("first stdout");
        }),
      ),
      second.client.activate(() =>
        captureStdout(async () => {
          console.log("second stdout");
          await Promise.resolve();
        }),
      ),
    ]);

    expect(firstLogs.getFinishedLogRecords().map((item) => item.body)).toEqual([
      "first stdout",
    ]);
    expect(secondLogs.getFinishedLogRecords().map((item) => item.body)).toEqual(
      ["second stdout"],
    );
  });

  it("closes active spans once and makes cached tracers no-op", async () => {
    const { client, exporter } = makeClient("closing");
    const tracer = client.getTracer("neatlogs.client.test");
    const active = tracer.startSpan("active");

    const first = client.shutdown("SIGTERM");
    const second = client.shutdown("ignored");
    expect(second).toBe(first);
    await expect(first).resolves.toBe(true);
    expect(active.isRecording()).toBe(false);

    const finished = exporter
      .getFinishedSpans()
      .find((span) => span.name === "active");
    expect(finished?.attributes["neatlogs.trace.interrupted"]).toBe(true);
    expect(tracer.startSpan("late").isRecording()).toBe(false);
    expect(() => client.activate(() => undefined)).toThrow(/closing or closed/);
  });

  it("finalizes custom-scope Client roots", async () => {
    const { client, exporter } = makeClient("custom-scope");
    client.getTracer("application.custom").startSpan("custom-root").end();
    await client.flush();
    const names = exporter.getFinishedSpans().map((span) => span.name);
    expect(names).toContain("custom-root");
    expect(names).toContain("neatlogs.trace.complete");
  });

  it("copies the process-scoped verification marker into its resource", async () => {
    const previous = process.env.OTEL_RESOURCE_ATTRIBUTES;
    process.env.OTEL_RESOURCE_ATTRIBUTES =
      "deployment.environment=test,neatlogs.verification.marker=run-123";
    try {
      const client = new Client({
        apiKey: "unused",
        workflowName: "verification",
        disableExport: true,
      });
      clients.push(client);
      expect(
        client.tracerProvider.resource.attributes[
          "neatlogs.verification.marker"
        ],
      ).toBe("run-123");
    } finally {
      if (previous === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES;
      else process.env.OTEL_RESOURCE_ATTRIBUTES = previous;
    }
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid maxExportBytes %s before creating a provider",
    (maxExportBytes) => {
      expect(
        () =>
          new Client({
            apiKey: "unused",
            workflowName: "invalid-byte-limit",
            disableExport: true,
            maxExportBytes,
          }),
      ).toThrow("maxExportBytes must be a positive safe integer");
    },
  );

  it("splits multi-span batches in Client using configured maxExportBytes", async () => {
    // The byte budget below is exact; keep machine-dependent attributes (the
    // checkout's commit, the test file's path) out of the encoded size.
    vi.stubEnv("NEATLOGS_VCS_DETECT", "false");
    vi.stubEnv("NEATLOGS_CAPTURE_CODE_LOCATION", "false");
    const batches: ReadableSpan[][] = [];
    const exporter: SpanExporter = {
      export(spans, callback) {
        batches.push([...spans]);
        callback({ code: 0 });
      },
      async shutdown() {},
      async forceFlush() {},
    };
    const client = new Client({
      apiKey: "unused",
      workflowName: "byte-limited-client",
      spanExporter: exporter,
      maxExportBytes: 2500,
      flushInterval: 60,
    });
    clients.push(client);

    const tracer = client.getTracer("byte-limit-integration");
    for (let index = 0; index < 3; index += 1) {
      const s = tracer.startSpan(`client-span-${index}`);
      s.setAttribute("neatlogs.llm.input", "a".repeat(1200));
      s.end();
    }
    await client.flush();

    expect(batches.map((batch) => batch.map((span) => span.name))).toEqual([
      ["client-span-0"],
      ["client-span-1"],
      ["client-span-2", "neatlogs.trace.complete"],
      ["neatlogs.trace.complete", "neatlogs.trace.complete"],
    ]);

    const unsplitEncoded = ProtobufTraceSerializer.serializeRequest(batches.flat());
    expect(unsplitEncoded).toBeDefined();
    expect(unsplitEncoded!.byteLength).toBeGreaterThan(2500);

    for (const batch of batches) {
      const encoded = ProtobufTraceSerializer.serializeRequest(batch);
      expect(encoded).toBeDefined();
      expect(encoded!.byteLength).toBeLessThanOrEqual(2500);
    }
  });
});
