"""Unit tests for the Trace-Only Root-Cause Diagnostics Engine."""

from __future__ import annotations

from llm_obs.agent import AgentRunRequest, FaultMode, ObservedRAGAgent
from llm_obs.diagnostics import (
    DiagnosticsConfig,
    FailureClass,
    TraceDiagnosticsEngine,
)
from llm_obs.llm_client import OfflineTestLLMClient
from llm_obs.telemetry import TelemetryRuntime
from llm_obs.tools import SREToolExecutor


def _run_mode(mode: FaultMode):
    rt = TelemetryRuntime(enable_memory_collector=True)
    agent = ObservedRAGAgent(
        llm_client=OfflineTestLLMClient(latency_ms=1.0),
        tool_executor=SREToolExecutor(loop_step_delay_ms=0.0),
    )
    resp = agent.run(
        AgentRunRequest(
            query="How do we execute a PostgreSQL primary failover with Patroni switchover?",
            service="payments-db",
            tool_name="check_service_health",
            fault_mode=mode,
        ),
        rt.tracer,
    )
    rt.flush()
    assert rt.memory_collector is not None
    tree = rt.memory_collector.get_trace(resp.trace_id)
    rt.shutdown()
    assert tree is not None
    return tree


def test_diagnose_healthy_trace() -> None:
    tree = _run_mode(FaultMode.NONE)
    engine = TraceDiagnosticsEngine(DiagnosticsConfig(baseline_input_tokens=300.0))
    report = engine.diagnose_trace(tree)
    assert report.classification == FailureClass.HEALTHY
    assert report.is_failure is False
    assert report.culprit_span_id is None
    assert report.silent_200_failure is False


def test_diagnose_failure_a_bad_retrieval() -> None:
    tree = _run_mode(FaultMode.BAD_RETRIEVAL_STALE_INDEX)
    engine = TraceDiagnosticsEngine(DiagnosticsConfig(baseline_input_tokens=300.0))
    report = engine.diagnose_trace(tree)
    assert report.classification == FailureClass.BAD_RETRIEVAL_STALE_INDEX
    assert report.is_failure is True
    assert report.silent_200_failure is True
    assert report.culprit_span_name == "rag.retrieve"
    assert report.waterfall_path == "agent.run -> rag.retrieve"
    assert report.anomalous_attributes["rag.max_similarity"] < 0.35


def test_diagnose_failure_b_tool_loop() -> None:
    tree = _run_mode(FaultMode.AGENT_TOOL_LOOP)
    engine = TraceDiagnosticsEngine(DiagnosticsConfig(baseline_input_tokens=300.0))
    report = engine.diagnose_trace(tree)
    assert report.classification == FailureClass.AGENT_TOOL_LOOP
    assert report.is_failure is True
    assert report.silent_200_failure is True
    assert report.culprit_span_name == "tool.execute"
    assert report.waterfall_path == "agent.run -> tool.execute"
    assert report.anomalous_attributes["tool.repeat_count"] == 4
    assert len(report.affected_span_ids) == 4


def test_diagnose_failure_c_prompt_bloat() -> None:
    tree = _run_mode(FaultMode.PROMPT_REGRESSION_TOKEN_BLOAT)
    engine = TraceDiagnosticsEngine(DiagnosticsConfig(baseline_input_tokens=300.0))
    report = engine.diagnose_trace(tree)
    assert report.classification == FailureClass.PROMPT_REGRESSION_TOKEN_BLOAT
    assert report.is_failure is True
    assert report.silent_200_failure is True
    assert report.culprit_span_name == "llm.call"
    assert report.waterfall_path == "agent.run -> llm.call"
    assert report.anomalous_attributes["anomaly.input_token_multiplier"] >= 3.0


def test_unsupervised_calibration_resists_bloat_outliers() -> None:
    healthy_trees = [_run_mode(FaultMode.NONE) for _ in range(5)]
    bloated_tree = _run_mode(FaultMode.PROMPT_REGRESSION_TOKEN_BLOAT)
    engine = TraceDiagnosticsEngine.calibrated_from_traces([*healthy_trees, bloated_tree])

    for t in healthy_trees:
        assert engine.diagnose_trace(t).classification == FailureClass.HEALTHY
    assert engine.diagnose_trace(bloated_tree).classification == (
        FailureClass.PROMPT_REGRESSION_TOKEN_BLOAT
    )


def test_diagnose_empty_spans_raises_value_error() -> None:
    import pytest

    engine = TraceDiagnosticsEngine()
    with pytest.raises(ValueError):
        engine.diagnose_spans([])


def test_diagnose_multiple_cooccurring_faults_reports_secondary() -> None:
    from llm_obs.telemetry import SpanRecord

    trace_id = "a" * 32
    root_id = "1" * 16
    spans = [
        SpanRecord(
            trace_id=trace_id,
            span_id=root_id,
            parent_span_id=None,
            name="agent.run",
            start_time_ns=1_000_000,
            end_time_ns=10_000_000,
            duration_ms=9.0,
            attributes={"http.response.status_code": 200, "prompt.template_version": "v2-bloated"},
        ),
        SpanRecord(
            trace_id=trace_id,
            span_id="2" * 16,
            parent_span_id=root_id,
            name="rag.retrieve",
            start_time_ns=1_500_000,
            end_time_ns=2_500_000,
            duration_ms=1.0,
            attributes={
                "rag.max_similarity": 0.11,
                "rag.mean_similarity": 0.08,
                "rag.index_version": "index_v0_stale",
                "rag.namespace": "legacy-office-archive-2021",
                "rag.doc_ids": [],
            },
        ),
        SpanRecord(
            trace_id=trace_id,
            span_id="3" * 16,
            parent_span_id=root_id,
            name="llm.call",
            start_time_ns=3_000_000,
            end_time_ns=9_000_000,
            duration_ms=6.0,
            attributes={
                "gen_ai.request.model": "meta-llama/Llama-3.1-8B-Instruct",
                "gen_ai.usage.input_tokens": 2200,
                "gen_ai.usage.output_tokens": 90,
                "gen_ai.usage.cost_usd": 0.00018,
                "llm.prompt_version": "v2-bloated",
            },
        ),
    ]
    engine = TraceDiagnosticsEngine(DiagnosticsConfig(baseline_input_tokens=400.0))
    report = engine.diagnose_spans(spans)
    assert report.classification == FailureClass.BAD_RETRIEVAL_STALE_INDEX
    assert len(report.secondary_findings) == 1
    assert report.secondary_findings[0].classification == FailureClass.PROMPT_REGRESSION_TOKEN_BLOAT

