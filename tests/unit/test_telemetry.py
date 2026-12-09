"""Unit tests for OpenTelemetry SDK instrumentation, JSONL export, and TraceTree."""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from llm_obs.telemetry import (
    SpanRecord,
    TelemetryRuntime,
    load_traces_from_jsonl,
    measure_span_overhead,
)

W3C_TRACE_RE = re.compile(r"^[0-9a-f]{32}$")
W3C_SPAN_RE = re.compile(r"^[0-9a-f]{16}$")


def test_w3c_ids_and_jsonl_roundtrip(tmp_path: Path) -> None:
    jsonl_file = tmp_path / "traces.jsonl"
    rt = TelemetryRuntime(jsonl_path=jsonl_file, enable_memory_collector=True)

    with rt.tracer.start_as_current_span("agent.run") as root:
        root.set_attribute("user_id", "u-1")
        with rt.tracer.start_as_current_span("rag.retrieve") as rag:
            rag.set_attribute("rag.max_similarity", 0.78)
        with rt.tracer.start_as_current_span("llm.call") as llm:
            llm.set_attribute("gen_ai.usage.input_tokens", 350)

    rt.flush()
    rt.shutdown()

    loaded = load_traces_from_jsonl(jsonl_file)
    assert len(loaded) == 1
    tree = loaded[0]
    assert W3C_TRACE_RE.match(tree.trace_id)
    assert len(tree.spans) == 3

    for sp in tree.spans:
        assert W3C_TRACE_RE.match(sp.trace_id)
        assert W3C_SPAN_RE.match(sp.span_id)
        if sp.parent_span_id is not None:
            assert W3C_SPAN_RE.match(sp.parent_span_id)

    paths = {item.span.name: item.waterfall_path for item in tree.waterfall}
    assert paths["agent.run"] == "agent.run"
    assert paths["rag.retrieve"] == "agent.run -> rag.retrieve"
    assert paths["llm.call"] == "agent.run -> llm.call"


def test_span_record_forbids_response_text_or_stdout() -> None:
    """Architectural guard: SpanRecord must reject non-OTel prose fields."""
    with pytest.raises(ValidationError):
        SpanRecord(
            trace_id="0" * 31 + "1",
            span_id="0" * 15 + "1",
            name="agent.run",
            start_time_ns=100,
            end_time_ns=200,
            duration_ms=0.0001,
            response_text="leaked prose",  # type: ignore[call-arg]
        )


def test_measure_span_overhead_produces_metrics(tmp_path: Path) -> None:
    stats = measure_span_overhead(iterations=25, jsonl_path=tmp_path / "oh.jsonl")
    assert stats["iterations"] == 25.0
    assert stats["spans_per_trace"] == 4.0
    assert stats["otel_total_ms"] > 0.0
    assert stats["overhead_per_span_ms"] >= 0.0
