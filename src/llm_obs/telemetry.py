"""OpenTelemetry SDK instrumentation, GenAI semantic conventions, and JSONL trace export.

All spans adhere to W3C trace context (`trace_id`: 32 lowercase hex chars, `span_id`: 16 lowercase
hex chars) and OpenTelemetry GenAI Semantic Conventions (`gen_ai.*`). Response prose and stdout
logs are intentionally excluded from exported span payloads so downstream diagnostics operate
strictly on structured telemetry.
"""

from __future__ import annotations

import threading
import time
from collections import defaultdict
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import (
    SimpleSpanProcessor,
    SpanExporter,
    SpanExportResult,
)
from opentelemetry.trace import NoOpTracerProvider, SpanKind, StatusCode, Tracer
from pydantic import BaseModel, ConfigDict, Field

# OpenTelemetry GenAI Semantic Convention & Agent Pipeline Attribute Keys
ATTR_USER_ID = "user_id"
ATTR_SESSION_ID = "session_id"
ATTR_PROMPT_TEMPLATE_VERSION = "prompt.template_version"
ATTR_AGENT_NAME = "gen_ai.agent.name"
ATTR_AGENT_STEPS = "agent.steps"
ATTR_HTTP_STATUS = "http.response.status_code"
ATTR_TOTAL_COST_USD = "gen_ai.usage.total_cost_usd"
ATTR_TOTAL_INPUT_TOKENS = "gen_ai.usage.total_input_tokens"
ATTR_TOTAL_OUTPUT_TOKENS = "gen_ai.usage.total_output_tokens"

ATTR_RAG_QUERY = "rag.query"
ATTR_RAG_TOP_K = "rag.top_k"
ATTR_RAG_MAX_SIMILARITY = "rag.max_similarity"
ATTR_RAG_MEAN_SIMILARITY = "rag.mean_similarity"
ATTR_RAG_INDEX_VERSION = "rag.index_version"
ATTR_RAG_NAMESPACE = "rag.namespace"
ATTR_RAG_DOC_IDS = "rag.doc_ids"
ATTR_RAG_LATENCY_MS = "rag.latency_ms"

ATTR_GEN_AI_SYSTEM = "gen_ai.system"
ATTR_GEN_AI_REQUEST_MODEL = "gen_ai.request.model"
ATTR_GEN_AI_RESPONSE_MODEL = "gen_ai.response.model"
ATTR_GEN_AI_INPUT_TOKENS = "gen_ai.usage.input_tokens"
ATTR_GEN_AI_OUTPUT_TOKENS = "gen_ai.usage.output_tokens"
ATTR_GEN_AI_COST_USD = "gen_ai.usage.cost_usd"
ATTR_LLM_PROMPT_VERSION = "llm.prompt_version"
ATTR_LLM_TTFT_MS = "llm.ttft_ms"
ATTR_LLM_LATENCY_MS = "llm.latency_ms"
ATTR_LLM_STREAM = "llm.stream"

ATTR_TOOL_NAME = "tool.name"
ATTR_TOOL_ARGS_HASH = "tool.args_hash"
ATTR_TOOL_STATUS = "tool.status"
ATTR_TOOL_RETRY_ATTEMPT = "tool.retry_attempt"
ATTR_TOOL_LATENCY_MS = "tool.latency_ms"
ATTR_TOOL_ERROR_CODE = "tool.error_code"


def format_trace_id(trace_id: int) -> str:
    """Format an OTel integer trace ID as a 32-character lowercase W3C hex string."""
    return f"{trace_id:032x}"


def format_span_id(span_id: int) -> str:
    """Format an OTel integer span ID as a 16-character lowercase W3C hex string."""
    return f"{span_id:016x}"


def _serialize_attr_value(value: Any) -> Any:
    if isinstance(value, tuple):
        return [_serialize_attr_value(v) for v in value]
    if isinstance(value, list):
        return [_serialize_attr_value(v) for v in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)


class SpanEventRecord(BaseModel):
    """Serialized OpenTelemetry span event."""

    model_config = ConfigDict(extra="forbid")

    name: str
    timestamp_ns: int
    attributes: dict[str, Any] = Field(default_factory=dict)


class SpanRecord(BaseModel):
    """Strict OpenTelemetry span record — contains ONLY structured OTel telemetry.

    `extra="forbid"` guarantees that application stdout logs or LLM response prose cannot
    sneak into the trace-only diagnostics pipeline.
    """

    model_config = ConfigDict(extra="forbid")

    trace_id: str
    span_id: str
    parent_span_id: str | None = None
    name: str
    kind: str = "INTERNAL"
    start_time_ns: int
    end_time_ns: int
    duration_ms: float
    status_code: str = "UNSET"
    status_description: str | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)
    events: list[SpanEventRecord] = Field(default_factory=list)
    resource: dict[str, Any] = Field(default_factory=dict)

    @classmethod
    def from_readable_span(cls, span: ReadableSpan) -> SpanRecord:
        ctx = span.get_span_context()
        parent = span.parent
        start_ns = int(span.start_time or 0)
        end_ns = int(span.end_time or start_ns)
        duration_ms = round(max(0, end_ns - start_ns) / 1_000_000.0, 3)

        attrs = {
            k: _serialize_attr_value(v) for k, v in (span.attributes or {}).items()
        }
        events = [
            SpanEventRecord(
                name=ev.name,
                timestamp_ns=int(ev.timestamp),
                attributes={
                    k: _serialize_attr_value(v)
                    for k, v in (ev.attributes or {}).items()
                },
            )
            for ev in span.events
        ]
        resource_attrs = (
            {k: _serialize_attr_value(v) for k, v in span.resource.attributes.items()}
            if span.resource and span.resource.attributes
            else {}
        )
        status_code = span.status.status_code.name if span.status else StatusCode.UNSET.name
        status_desc = span.status.description if span.status else None
        kind_name = span.kind.name if isinstance(span.kind, SpanKind) else str(span.kind)

        return cls(
            trace_id=format_trace_id(ctx.trace_id),
            span_id=format_span_id(ctx.span_id),
            parent_span_id=format_span_id(parent.span_id) if parent else None,
            name=span.name,
            kind=kind_name,
            start_time_ns=start_ns,
            end_time_ns=end_ns,
            duration_ms=duration_ms,
            status_code=status_code,
            status_description=status_desc,
            attributes=attrs,
            events=events,
            resource=resource_attrs,
        )


class WaterfallSpan(BaseModel):
    """Span enriched with waterfall offsets and tree depth for UI & RCA paths."""

    span: SpanRecord
    depth: int
    offset_ms: float
    waterfall_path: str


class TraceTree(BaseModel):
    """Assembled OpenTelemetry trace tree for a single W3C `trace_id`."""

    trace_id: str
    root_span_id: str | None
    start_time_ns: int
    end_time_ns: int
    total_duration_ms: float
    spans: list[SpanRecord]
    waterfall: list[WaterfallSpan] = Field(default_factory=list)

    @classmethod
    def from_spans(cls, trace_id: str, spans: Sequence[SpanRecord]) -> TraceTree:
        if not spans:
            raise ValueError(f"Cannot assemble TraceTree for empty span list ({trace_id})")

        ordered = sorted(spans, key=lambda s: (s.start_time_ns, s.end_time_ns, s.span_id))
        by_id = {s.span_id: s for s in ordered}
        children: dict[str | None, list[SpanRecord]] = defaultdict(list)
        roots: list[SpanRecord] = []

        for sp in ordered:
            if sp.parent_span_id and sp.parent_span_id in by_id:
                children[sp.parent_span_id].append(sp)
            else:
                roots.append(sp)

        for kid_list in children.values():
            kid_list.sort(key=lambda s: (s.start_time_ns, s.span_id))
        roots.sort(key=lambda s: (s.start_time_ns, s.span_id))

        min_start = min(s.start_time_ns for s in ordered)
        max_end = max(s.end_time_ns for s in ordered)
        total_ms = round(max(0, max_end - min_start) / 1_000_000.0, 3)

        waterfall: list[WaterfallSpan] = []

        def _walk(node: SpanRecord, depth: int, prefix: list[str]) -> None:
            path_parts = [*prefix, node.name]
            offset_ms = round(max(0, node.start_time_ns - min_start) / 1_000_000.0, 3)
            waterfall.append(
                WaterfallSpan(
                    span=node,
                    depth=depth,
                    offset_ms=offset_ms,
                    waterfall_path=" -> ".join(path_parts),
                )
            )
            for child in children.get(node.span_id, []):
                _walk(child, depth + 1, path_parts)

        for root in roots:
            _walk(root, 0, [])

        root_id = roots[0].span_id if roots else None
        return cls(
            trace_id=trace_id,
            root_span_id=root_id,
            start_time_ns=min_start,
            end_time_ns=max_end,
            total_duration_ms=total_ms,
            spans=ordered,
            waterfall=waterfall,
        )

    def path_for(self, span_id: str) -> str:
        for item in self.waterfall:
            if item.span.span_id == span_id:
                return item.waterfall_path
        return span_id

    def root_span(self) -> SpanRecord | None:
        for sp in self.spans:
            if sp.span_id == self.root_span_id:
                return sp
        return self.spans[0] if self.spans else None


class JSONLSpanExporter(SpanExporter):
    """Thread-safe OpenTelemetry SpanExporter writing completed spans to JSONL."""

    def __init__(self, output_path: str | Path) -> None:
        self.output_path = Path(output_path)
        self.output_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self.exported_count = 0

    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        try:
            lines: list[str] = []
            for span in spans:
                record = SpanRecord.from_readable_span(span)
                lines.append(record.model_dump_json())
            with self._lock, self.output_path.open("a", encoding="utf-8") as fh:
                for line in lines:
                    fh.write(line + "\n")
                self.exported_count += len(lines)
            return SpanExportResult.SUCCESS
        except Exception:
            return SpanExportResult.FAILURE

    def shutdown(self) -> None:
        return None

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return True


class InMemorySpanCollector(SpanExporter):
    """In-memory OpenTelemetry SpanExporter for tests and embedded runtime queries."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.spans: list[SpanRecord] = []

    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        with self._lock:
            for sp in spans:
                self.spans.append(SpanRecord.from_readable_span(sp))
        return SpanExportResult.SUCCESS

    def clear(self) -> None:
        with self._lock:
            self.spans.clear()

    def traces(self) -> list[TraceTree]:
        return group_spans_into_traces(self.spans)

    def get_trace(self, trace_id: str) -> TraceTree | None:
        matching = [sp for sp in self.spans if sp.trace_id == trace_id]
        if not matching:
            return None
        return TraceTree.from_spans(trace_id, matching)

    def shutdown(self) -> None:
        return None

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return True


class TelemetryRuntime:
    """Encapsulates an isolated OpenTelemetry TracerProvider and attached exporters."""

    def __init__(
        self,
        service_name: str = "llm-observability-otel",
        service_version: str = "0.1.0",
        environment: str = "production",
        jsonl_path: str | Path | None = None,
        enable_memory_collector: bool = True,
    ) -> None:
        resource = Resource.create(
            {
                "service.name": service_name,
                "service.version": service_version,
                "deployment.environment": environment,
            }
        )
        self.provider = TracerProvider(resource=resource)
        self.jsonl_exporter: JSONLSpanExporter | None = None
        self.memory_collector: InMemorySpanCollector | None = None

        if jsonl_path is not None:
            self.jsonl_exporter = JSONLSpanExporter(jsonl_path)
            self.provider.add_span_processor(SimpleSpanProcessor(self.jsonl_exporter))

        if enable_memory_collector:
            self.memory_collector = InMemorySpanCollector()
            self.provider.add_span_processor(SimpleSpanProcessor(self.memory_collector))

        self.tracer: Tracer = self.provider.get_tracer(service_name, service_version)

    def flush(self) -> None:
        self.provider.force_flush()

    def shutdown(self) -> None:
        self.provider.shutdown()


def group_spans_into_traces(spans: Sequence[SpanRecord]) -> list[TraceTree]:
    """Group a flat sequence of SpanRecord objects into chronologically ordered TraceTrees."""
    grouped: dict[str, list[SpanRecord]] = defaultdict(list)
    for sp in spans:
        grouped[sp.trace_id].append(sp)
    trees = [TraceTree.from_spans(tid, sp_list) for tid, sp_list in grouped.items()]
    trees.sort(key=lambda t: t.start_time_ns)
    return trees


def load_traces_from_jsonl(path: str | Path) -> list[TraceTree]:
    """Read OTel JSONL spans from disk and assemble hierarchical TraceTrees."""
    file_path = Path(path)
    if not file_path.exists():
        return []
    spans: list[SpanRecord] = []
    with file_path.open("r", encoding="utf-8") as fh:
        for raw_line in fh:
            line = raw_line.strip()
            if not line:
                continue
            spans.append(SpanRecord.model_validate_json(line))
    return group_spans_into_traces(spans)


def measure_span_overhead(
    iterations: int = 500,
    jsonl_path: str | Path | None = None,
) -> dict[str, float]:
    """Measure real OpenTelemetry SDK instrumentation overhead vs NoOpTracerProvider.

    Simulates a 4-span agent trace (`agent.run` -> `rag.retrieve`, `tool.execute`, `llm.call`)
    with identical attribute cardinality across `iterations` runs.
    """
    noop_tracer = NoOpTracerProvider().get_tracer("overhead-noop")
    otel_runtime = TelemetryRuntime(
        service_name="overhead-bench",
        jsonl_path=jsonl_path,
        enable_memory_collector=jsonl_path is None,
    )
    otel_tracer = otel_runtime.tracer

    def _run_batch(tracer: Tracer) -> float:
        start = time.perf_counter()
        for i in range(iterations):
            with tracer.start_as_current_span("agent.run") as root:
                root.set_attribute(ATTR_USER_ID, f"user-{i}")
                root.set_attribute(ATTR_SESSION_ID, f"sess-{i}")
                root.set_attribute(ATTR_PROMPT_TEMPLATE_VERSION, "v1-concise")
                with tracer.start_as_current_span("rag.retrieve") as rag:
                    rag.set_attribute(ATTR_RAG_QUERY, "postgres failover runbook")
                    rag.set_attribute(ATTR_RAG_TOP_K, 3)
                    rag.set_attribute(ATTR_RAG_MAX_SIMILARITY, 0.72)
                    rag.set_attribute(ATTR_RAG_MEAN_SIMILARITY, 0.61)
                    rag.set_attribute(ATTR_RAG_INDEX_VERSION, "index_v3_prod")
                    rag.set_attribute(ATTR_RAG_DOC_IDS, ["doc-pg-01", "doc-pg-02", "doc-pg-03"])
                    rag.set_attribute(ATTR_RAG_LATENCY_MS, 1.4)
                with tracer.start_as_current_span("tool.execute") as tool:
                    tool.set_attribute(ATTR_TOOL_NAME, "check_service_health")
                    tool.set_attribute(ATTR_TOOL_ARGS_HASH, "a1b2c3d4e5f60708")
                    tool.set_attribute(ATTR_TOOL_STATUS, "ok")
                    tool.set_attribute(ATTR_TOOL_RETRY_ATTEMPT, 1)
                    tool.set_attribute(ATTR_TOOL_LATENCY_MS, 2.1)
                with tracer.start_as_current_span("llm.call") as llm:
                    llm.set_attribute(ATTR_GEN_AI_SYSTEM, "huggingface_router")
                    llm.set_attribute(ATTR_GEN_AI_REQUEST_MODEL, "meta-llama/Llama-3.1-8B-Instruct")
                    llm.set_attribute(ATTR_GEN_AI_INPUT_TOKENS, 390)
                    llm.set_attribute(ATTR_GEN_AI_OUTPUT_TOKENS, 85)
                    llm.set_attribute(ATTR_GEN_AI_COST_USD, 0.000031)
                    llm.set_attribute(ATTR_LLM_PROMPT_VERSION, "v1-concise")
                    llm.set_attribute(ATTR_LLM_TTFT_MS, 185.0)
                root.set_attribute(ATTR_TOTAL_COST_USD, 0.000031)
        return (time.perf_counter() - start) * 1000.0

    # Warmup
    _run_batch(noop_tracer)
    noop_ms = _run_batch(noop_tracer)
    otel_ms = _run_batch(otel_tracer)
    otel_runtime.shutdown()

    spans_per_trace = 4
    total_spans = iterations * spans_per_trace
    delta_ms = max(0.0, otel_ms - noop_ms)
    return {
        "iterations": float(iterations),
        "spans_per_trace": float(spans_per_trace),
        "noop_total_ms": round(noop_ms, 3),
        "otel_total_ms": round(otel_ms, 3),
        "overhead_per_trace_ms": round(delta_ms / iterations, 4),
        "overhead_per_span_ms": round(delta_ms / total_spans, 4),
    }
