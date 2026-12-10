"""Offline integration tests for the full 30-trace pipeline and FastAPI inspector."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient

from bench.gen_dataset import build_dataset
from llm_obs.agent import AgentRunRequest, FaultMode, ObservedRAGAgent
from llm_obs.baseline import BaselineHTTPMonitor
from llm_obs.diagnostics import FailureClass, TraceDiagnosticsEngine
from llm_obs.llm_client import OfflineTestLLMClient
from llm_obs.server import create_app
from llm_obs.telemetry import TelemetryRuntime, load_traces_from_jsonl
from llm_obs.tools import SREToolExecutor


def test_full_30_case_offline_jsonl_pipeline_and_fastapi(tmp_path: Path) -> None:
    trace_file = tmp_path / "offline_traces.jsonl"
    results_file = tmp_path / "results.json"

    cases = build_dataset()
    assert len(cases) == 30

    rt = TelemetryRuntime(jsonl_path=trace_file, enable_memory_collector=False)
    agent = ObservedRAGAgent(
        llm_client=OfflineTestLLMClient(latency_ms=1.0),
        tool_executor=SREToolExecutor(loop_step_delay_ms=0.0),
    )
    baseline = BaselineHTTPMonitor()

    truth_by_trace: dict[str, tuple[str, str | None]] = {}
    baseline_caught_failures = 0

    for case in cases:
        resp = agent.run(
            AgentRunRequest(
                query=case.query,
                service=case.service,
                tool_name=case.tool_name,
                model=case.model,
                fault_mode=FaultMode(case.fault_mode),
            ),
            rt.tracer,
        )
        assert resp.http_status_code == 200
        truth_by_trace[resp.trace_id] = (case.fault_mode, case.expected_culprit_span_name)
        verdict = baseline.evaluate(resp.trace_id, resp.http_status_code, resp.answer)
        if case.fault_mode != FailureClass.HEALTHY.value and verdict.is_failure:
            baseline_caught_failures += 1

    rt.flush()
    rt.shutdown()

    # Baseline must miss all 15 silent-200 failures
    assert baseline_caught_failures == 0

    # Reload strictly from JSONL spans and run trace-only diagnostics
    trees = load_traces_from_jsonl(trace_file)
    assert len(trees) == 30
    engine = TraceDiagnosticsEngine.calibrated_from_traces(trees)

    for tree in trees:
        expected_cls, expected_span = truth_by_trace[tree.trace_id]
        diag = engine.diagnose_trace(tree)
        assert diag.classification.value == expected_cls, (
            f"Trace {tree.trace_id} expected {expected_cls}, got {diag.classification.value}"
        )
        assert diag.culprit_span_name == expected_span

    # Write minimal results.json and exercise FastAPI inspector endpoints
    results_file.write_text(
        json.dumps({"summary": {"total_traces": 30}, "traces": []}), encoding="utf-8"
    )
    app = create_app(
        trace_file=trace_file,
        results_file=results_file,
        llm_client=OfflineTestLLMClient(latency_ms=1.0),
    )
    client = TestClient(app)

    assert client.get("/health").json()["traces_loaded"] == 30
    assert client.get("/").status_code == 200

    list_resp = client.get("/v1/traces").json()
    assert list_resp["total"] == 30

    sample_id = list_resp["traces"][0]["trace_id"]
    detail = client.get(f"/v1/traces/{sample_id}").json()
    assert detail["trace"]["trace_id"] == sample_id
    assert "diagnosis" in detail

    # Test stateless POST /v1/diagnose with raw OTel spans
    raw_spans = detail["trace"]["spans"]
    diag_resp = client.post("/v1/diagnose", json={"spans": raw_spans})
    assert diag_resp.status_code == 200
    assert diag_resp.json()["trace_id"] == sample_id

    # Test POST /v1/agent/run with injected tool loop
    run_resp = client.post(
        "/v1/agent/run",
        json={
            "query": "How do we recover Kafka consumer group lag?",
            "service": "order-events-kafka",
            "fault_mode": "AGENT_TOOL_LOOP",
        },
    )
    assert run_resp.status_code == 200
    body = run_resp.json()
    assert body["http_status_code"] == 200
    assert body["diagnosis"]["classification"] == "AGENT_TOOL_LOOP"
    assert body["diagnosis"]["culprit_span_name"] == "tool.execute"


def test_committed_live_traces_and_ui_routes() -> None:
    """Verify recorded live OTel JSONL traces load cleanly and match Trace-Only RCA."""
    repo_root = Path(__file__).resolve().parents[2]
    live_traces = repo_root / "bench" / "results" / "live_otel_traces.jsonl"
    live_results = repo_root / "bench" / "results" / "results.json"
    assert live_traces.exists() and live_results.exists()

    app = create_app(trace_file=live_traces, results_file=live_results)
    client = TestClient(app)

    assert client.get("/health").json()["traces_loaded"] == 30
    assert client.get("/architecture.svg").status_code == 200
    assert client.get("/architecture.excalidraw").status_code == 200
    assert client.get("/static/app.js").status_code == 200
    assert client.get("/styles.css").status_code == 200
    assert client.get("/app.js").status_code == 200
    assert client.get("/data/results.json").json()["otel_metrics"]["f1"] == 1.0
    assert client.get("/data/traces.json").json()["total"] == 30
    assert client.get("/v1/benchmark").json()["otel_metrics"]["f1"] == 1.0

    listed = client.get("/v1/traces").json()
    assert listed["total"] == 30
    failures = [t for t in listed["traces"] if t["is_failure"]]
    assert len(failures) == 15
    assert all(t["silent_200_failure"] for t in failures)

