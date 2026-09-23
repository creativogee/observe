import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createInstanceDecorator } from "./create-instance-decorator.js";

class TestService {
  work() {
    return "ok";
  }

  recurse(n: number): number {
    return n <= 0 ? 0 : this.recurse(n - 1);
  }
}

describe("createInstanceDecorator", () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;

  beforeEach(() => {
    context.disable();
    trace.disable();

    const contextManager = new AsyncLocalStorageContextManager();
    contextManager.enable();
    context.setGlobalContextManager(contextManager);

    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.setGlobalTracerProvider(provider);
  });

  afterEach(async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
  });

  it("produces a child span named TestService.work inside an active root span", () => {
    const decorate = createInstanceDecorator({
      skipInstrumentation: () => false,
    });
    const service = decorate(new TestService()) as TestService;
    const tracer = trace.getTracer("@crudmates/observe");

    tracer.startActiveSpan("root", (root) => {
      service.work();
      root.end();
    });

    const spans = exporter.getFinishedSpans();
    const root = spans.find((span) => span.name === "root");
    const child = spans.find((span) => span.name === "TestService.work");

    expect(root).toBeDefined();
    expect(child).toBeDefined();
    expect(child!.parentSpanContext?.spanId).toBe(root!.spanContext().spanId);
  });

  it("does not record a span when called outside any active span", () => {
    const decorate = createInstanceDecorator({
      skipInstrumentation: () => false,
    });
    const service = decorate(new TestService()) as TestService;

    service.work();

    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it("leaves the instance unproxied when skipInstrumentation returns true", () => {
    const instance = new TestService();
    // Reference identity only, never invoked detached from `instance`.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const originalWork = instance.work;
    const decorate = createInstanceDecorator({
      skipInstrumentation: () => true,
    });
    const decorated = decorate(instance) as TestService;

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(decorated.work).toBe(originalWork);
  });

  it("does not throw on recursive / re-entrant calls", () => {
    const decorate = createInstanceDecorator({
      skipInstrumentation: () => false,
    });
    const service = decorate(new TestService()) as TestService;
    const tracer = trace.getTracer("@crudmates/observe");

    expect(() => {
      tracer.startActiveSpan("root", (root) => {
        service.recurse(3);
        root.end();
      });
    }).not.toThrow();
  });
});

describe("span error classification", () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;

  beforeEach(() => {
    context.disable();
    trace.disable();
    const contextManager = new AsyncLocalStorageContextManager();
    contextManager.enable();
    context.setGlobalContextManager(contextManager);
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.setGlobalTracerProvider(provider);
  });

  afterEach(async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
  });

  class HttpishError extends Error {
    constructor(
      message: string,
      private readonly code: number,
    ) {
      super(message);
    }
    getStatus() {
      return this.code;
    }
  }

  class Service {
    reject(err: Error): Promise<never> {
      return Promise.reject(err);
    }
    throwSync(err: Error): never {
      throw err;
    }
  }

  function instrumented(): Service {
    const decorator = createInstanceDecorator({
      skipInstrumentation: () => false,
    });
    return decorator(new Service()) as Service;
  }

  async function statusOfRejection(err: Error) {
    const svc = instrumented();
    await trace.getTracer("test").startActiveSpan("root", async (root) => {
      await svc.reject(err).catch(() => undefined);
      root.end();
    });
    return exporter.getFinishedSpans().find((s) => s.name === "Service.reject")
      ?.status.code;
  }

  it("does not mark the span ERROR for a 4xx exception", async () => {
    // A wrong password is the application working, not a fault. Marking it
    // ERROR keeps every failed login at 100% through tail sampling and
    // inflates the RED error rate permanently.
    expect(await statusOfRejection(new HttpishError("bad password", 401))).toBe(
      SpanStatusCode.UNSET,
    );
  });

  it("marks the span ERROR for a 5xx exception", async () => {
    expect(await statusOfRejection(new HttpishError("db down", 503))).toBe(
      SpanStatusCode.ERROR,
    );
  });

  it("marks the span ERROR when the error carries no status", async () => {
    expect(await statusOfRejection(new Error("boom"))).toBe(
      SpanStatusCode.ERROR,
    );
  });

  it("reads a plain `status` property too", async () => {
    expect(
      await statusOfRejection(
        Object.assign(new Error("nope"), { status: 404 }),
      ),
    ).toBe(SpanStatusCode.UNSET);
  });

  it("records the exception regardless of status", async () => {
    await statusOfRejection(new HttpishError("bad password", 401));
    const span = exporter
      .getFinishedSpans()
      .find((s) => s.name === "Service.reject");
    // Not flagged as a failure, but the detail is still on the span.
    expect(span?.events.some((e) => e.name === "exception")).toBe(true);
  });

  it("applies the same rule to synchronous throws", async () => {
    const svc = instrumented();
    trace.getTracer("test").startActiveSpan("root", (root) => {
      try {
        svc.throwSync(new HttpishError("bad password", 400));
      } catch {
        // expected
      }
      root.end();
    });
    expect(
      exporter.getFinishedSpans().find((s) => s.name === "Service.throwSync")
        ?.status.code,
    ).toBe(SpanStatusCode.UNSET);
  });

  it("survives an error whose getStatus() throws", async () => {
    const hostile = Object.assign(new Error("hostile"), {
      getStatus() {
        throw new Error("nope");
      },
    });
    expect(await statusOfRejection(hostile)).toBe(SpanStatusCode.ERROR);
  });
});
