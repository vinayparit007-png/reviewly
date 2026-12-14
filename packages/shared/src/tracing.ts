import { context, propagation, SpanStatusCode, trace, type Attributes } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  ConsoleSpanExporter,
  SimpleSpanProcessor,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

let started = false;

/**
 * Start OpenTelemetry tracing. With no exporter configured the API calls below are
 * cheap no-ops, so instrumented code never needs `if (tracingEnabled)` checks.
 */
export function initTracing(serviceName: string, opts: { otlpEndpoint?: string; console?: boolean } = {}) {
  if (started) return;
  started = true;
  const spanProcessors: SpanProcessor[] = [];
  if (opts.otlpEndpoint)
    spanProcessors.push(new BatchSpanProcessor(new OTLPTraceExporter({ url: opts.otlpEndpoint })));
  if (opts.console) spanProcessors.push(new SimpleSpanProcessor(new ConsoleSpanExporter()));
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": serviceName }),
    spanProcessors,
  });
  // register() also installs the W3C trace-context propagator used by inject/extract below.
  provider.register();
}

const tracer = () => trace.getTracer("reviewly");

/** Run fn inside a span; errors are recorded on the span and re-thrown. */
export async function withSpan<T>(name: string, attributes: Attributes, fn: () => Promise<T>): Promise<T> {
  return tracer().startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn();
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * Serialize the current trace context into a plain object we can store in the job
 * payload. The webhook request and the worker run in different processes, possibly
 * minutes apart; carrying `traceparent` through Redis is what joins them into ONE trace.
 */
export function injectTraceContext(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}

/** Run fn with a parent context extracted from a job payload's carrier. */
export function withExtractedContext<T>(carrier: Record<string, string> | undefined, fn: () => T): T {
  if (!carrier) return fn();
  return context.with(propagation.extract(context.active(), carrier), fn);
}
