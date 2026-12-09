"""Live 30-trace OpenTelemetry benchmark harness (100% real HF Inference Router calls).

Executes 15 healthy runs + 5 Failure A (`BAD_RETRIEVAL_STALE_INDEX`) + 5 Failure B
(`AGENT_TOOL_LOOP`) + 5 Failure C (`PROMPT_REGRESSION_TOKEN_BLOAT`) against real upstream
models (`meta-llama/Llama-3.1-8B-Instruct` and `Qwen/Qwen2.5-72B-Instruct`), exports all
W3C OpenTelemetry spans to `bench/results/live_otel_traces.jsonl`, and evaluates:

1. Baseline Monitor (HTTP status + response length + error-keyword scan)
2. Trace-Only OTel Diagnostics Engine (strictly reads ONLY `live_otel_traces.jsonl`)

Writes complete results to `bench/results/results.json`.
"""

from __future__ import annotations

import json
import os
import platform
import statistics
import sys
import tempfile
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from bench.gen_dataset import BenchmarkCase, build_dataset
from llm_obs.agent import AgentRunRequest, FaultMode, ObservedRAGAgent
from llm_obs.baseline import BaselineHTTPMonitor
from llm_obs.diagnostics import FailureClass, TraceDiagnosticsEngine
from llm_obs.llm_client import HFRouterLLMClient
from llm_obs.telemetry import (
    ATTR_GEN_AI_COST_USD,
    ATTR_GEN_AI_INPUT_TOKENS,
    ATTR_GEN_AI_OUTPUT_TOKENS,
    ATTR_LLM_TTFT_MS,
    ATTR_RAG_MAX_SIMILARITY,
    TelemetryRuntime,
    load_traces_from_jsonl,
    measure_span_overhead,
)

REPO_ROOT = Path(__file__).resolve().parents[1]
RESULTS_DIR = REPO_ROOT / "bench" / "results"
TRACES_FILE = RESULTS_DIR / "live_otel_traces.jsonl"
RESULTS_FILE = RESULTS_DIR / "results.json"


def _compute_binary_metrics(
    y_true_failure: list[bool], y_pred_failure: list[bool]
) -> dict[str, Any]:
    tp = sum(1 for t, p in zip(y_true_failure, y_pred_failure, strict=True) if t and p)
    fp = sum(1 for t, p in zip(y_true_failure, y_pred_failure, strict=True) if not t and p)
    fn = sum(1 for t, p in zip(y_true_failure, y_pred_failure, strict=True) if t and not p)
    tn = sum(1 for t, p in zip(y_true_failure, y_pred_failure, strict=True) if not t and not p)
    precision = tp / (tp + fp) if (tp + fp) > 0 else 0.0
    recall = tp / (tp + fn) if (tp + fn) > 0 else 0.0
    f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) > 0 else 0.0
    return {
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "tn": tn,
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "f1": round(f1, 4),
    }


def _execute_case_with_retry(
    agent: ObservedRAGAgent,
    case: BenchmarkCase,
    runtime: TelemetryRuntime,
    max_attempts: int = 3,
) -> Any:
    last_exc: Exception | None = None
    for attempt in range(1, max_attempts + 1):
        try:
            req = AgentRunRequest(
                query=case.query,
                service=case.service,
                tool_name=case.tool_name,
                user_id="bench-sre-bot",
                session_id=f"bench-{case.case_id}",
                model=case.model,
                fault_mode=FaultMode(case.fault_mode),
            )
            return agent.run(req, runtime.tracer)
        except Exception as exc:
            last_exc = exc
            if attempt < max_attempts:
                time.sleep(1.5 * attempt)
    raise RuntimeError(f"Case {case.case_id} failed after {max_attempts} attempts: {last_exc}")


def main() -> None:
    if not os.environ.get("HF_TOKEN"):
        sys.stderr.write("ERROR: HF_TOKEN must be set to run the live 30-trace benchmark.\n")
        sys.exit(1)

    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    if TRACES_FILE.exists():
        TRACES_FILE.unlink()

    cases = build_dataset()
    llm_client = HFRouterLLMClient(timeout_seconds=60.0)
    agent = ObservedRAGAgent(llm_client=llm_client)
    baseline_monitor = BaselineHTTPMonitor()

    runtime = TelemetryRuntime(
        service_name="llm-observability-otel",
        service_version="0.1.0",
        environment="live-benchmark",
        jsonl_path=TRACES_FILE,
        enable_memory_collector=False,
    )

    run_records: dict[str, dict[str, Any]] = {}
    t_suite_start = time.perf_counter()

    try:
        for idx, case in enumerate(cases, start=1):
            resp = _execute_case_with_retry(agent, case, runtime)
            base_verdict = baseline_monitor.evaluate(
                trace_id=resp.trace_id,
                http_status_code=resp.http_status_code,
                response_text=resp.answer,
            )
            run_records[resp.trace_id] = {
                "case_id": case.case_id,
                "ground_truth": case.fault_mode,
                "expected_culprit_span_name": case.expected_culprit_span_name,
                "trace_id": resp.trace_id,
                "model_requested": case.model,
                "model_responded": resp.model,
                "provider": resp.llm.provider,
                "http_status_code": resp.http_status_code,
                "response_length_chars": len(resp.answer),
                "baseline_is_failure": base_verdict.is_failure,
                "baseline_predicted_class": base_verdict.predicted_class,
                "baseline_reason": base_verdict.reason,
            }
            print(
                f"[{idx:02d}/{len(cases)}] {case.case_id:24s} "
                f"model={case.model.split('/')[-1]:22s} "
                f"http={resp.http_status_code} "
                f"in_tok={resp.llm.input_tokens:4d} "
                f"sim={resp.retrieval.max_similarity:.3f} "
                f"tools={len(resp.tool_calls)} "
                f"ttft={resp.llm.ttft_ms:6.1f}ms"
            )
    finally:
        runtime.flush()
        runtime.shutdown()

    suite_wall_s = round(time.perf_counter() - t_suite_start, 2)

    # Strictly reload traces from disk (ZERO access to response prose or stdout logs)
    traces = load_traces_from_jsonl(TRACES_FILE)
    if len(traces) != len(cases):
        raise RuntimeError(f"Expected {len(cases)} exported traces, loaded {len(traces)}.")

    # Unsupervised calibration directly from the exported OTel traces
    engine = TraceDiagnosticsEngine.calibrated_from_traces(traces)

    y_true_fail: list[bool] = []
    y_base_fail: list[bool] = []
    y_otel_fail: list[bool] = []

    base_rca_exact = 0
    otel_rca_exact = 0
    otel_culprit_exact = 0
    silent_200_total = 0
    base_silent_caught = 0
    otel_silent_caught = 0

    enriched_traces: list[dict[str, Any]] = []
    per_class: dict[str, list[dict[str, Any]]] = {
        FailureClass.HEALTHY.value: [],
        FailureClass.BAD_RETRIEVAL_STALE_INDEX.value: [],
        FailureClass.AGENT_TOOL_LOOP.value: [],
        FailureClass.PROMPT_REGRESSION_TOKEN_BLOAT.value: [],
    }

    for tree in traces:
        meta = run_records[tree.trace_id]
        diag = engine.diagnose_trace(tree)
        gt = meta["ground_truth"]
        is_gt_failure = gt != FailureClass.HEALTHY.value

        y_true_fail.append(is_gt_failure)
        y_base_fail.append(bool(meta["baseline_is_failure"]))
        y_otel_fail.append(diag.is_failure)

        if meta["baseline_predicted_class"] == gt:
            base_rca_exact += 1
        if diag.classification.value == gt:
            otel_rca_exact += 1

        expected_span_name = meta["expected_culprit_span_name"]
        culprit_match = diag.culprit_span_name == expected_span_name and (
            (expected_span_name is None and diag.culprit_span_id is None)
            or (expected_span_name is not None and diag.culprit_span_id is not None)
        )
        if culprit_match:
            otel_culprit_exact += 1

        if is_gt_failure and meta["http_status_code"] == 200:
            silent_200_total += 1
            if meta["baseline_is_failure"]:
                base_silent_caught += 1
            if diag.is_failure:
                otel_silent_caught += 1

        rag_span = next((s for s in tree.spans if s.name == "rag.retrieve"), None)
        llm_span = next((s for s in tree.spans if s.name == "llm.call"), None)
        tool_spans = [s for s in tree.spans if s.name == "tool.execute"]

        row = {
            **meta,
            "otel_classification": diag.classification.value,
            "otel_is_failure": diag.is_failure,
            "otel_culprit_span_id": diag.culprit_span_id,
            "otel_culprit_span_name": diag.culprit_span_name,
            "otel_waterfall_path": diag.waterfall_path,
            "otel_rca_exact": diag.classification.value == gt,
            "otel_culprit_exact": culprit_match,
            "span_count": len(tree.spans),
            "tool_span_count": len(tool_spans),
            "total_duration_ms": tree.total_duration_ms,
            "rag_max_similarity": float(
                rag_span.attributes.get(ATTR_RAG_MAX_SIMILARITY, 0.0) if rag_span else 0.0
            ),
            "input_tokens": int(
                llm_span.attributes.get(ATTR_GEN_AI_INPUT_TOKENS, 0) if llm_span else 0
            ),
            "output_tokens": int(
                llm_span.attributes.get(ATTR_GEN_AI_OUTPUT_TOKENS, 0) if llm_span else 0
            ),
            "ttft_ms": float(llm_span.attributes.get(ATTR_LLM_TTFT_MS, 0.0) if llm_span else 0.0),
            "cost_usd": float(
                llm_span.attributes.get(ATTR_GEN_AI_COST_USD, 0.0) if llm_span else 0.0
            ),
        }
        enriched_traces.append(row)
        per_class[gt].append(row)

    base_bin = _compute_binary_metrics(y_true_fail, y_base_fail)
    otel_bin = _compute_binary_metrics(y_true_fail, y_otel_fail)

    with tempfile.NamedTemporaryFile(suffix=".jsonl", delete=False) as tmp:
        tmp_path = Path(tmp.name)
    try:
        overhead = measure_span_overhead(iterations=500, jsonl_path=tmp_path)
    finally:
        tmp_path.unlink(missing_ok=True)

    breakdown: dict[str, Any] = {}
    for cls_name, rows in per_class.items():
        breakdown[cls_name] = {
            "count": len(rows),
            "http_200_count": sum(1 for r in rows if r["http_status_code"] == 200),
            "baseline_flagged": sum(1 for r in rows if r["baseline_is_failure"]),
            "otel_flagged": sum(1 for r in rows if r["otel_is_failure"]),
            "otel_detected_exact": sum(1 for r in rows if r["otel_rca_exact"]),
            "otel_culprit_exact": sum(1 for r in rows if r["otel_culprit_exact"]),
            "mean_input_tokens": round(statistics.mean(r["input_tokens"] for r in rows), 2),
            "mean_output_tokens": round(statistics.mean(r["output_tokens"] for r in rows), 2),
            "mean_max_similarity": round(statistics.mean(r["rag_max_similarity"] for r in rows), 4),
            "mean_tool_spans": round(statistics.mean(r["tool_span_count"] for r in rows), 2),
            "mean_ttft_ms": round(statistics.mean(r["ttft_ms"] for r in rows), 2),
            "mean_duration_ms": round(statistics.mean(r["total_duration_ms"] for r in rows), 2),
            "mean_cost_usd": round(statistics.mean(r["cost_usd"] for r in rows), 8),
        }

    total_traces = len(enriched_traces)
    results = {
        "metadata": {
            "recorded_at_utc": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "execution_mode": "100% live upstream models via Hugging Face Inference Router",
            "host": f"{platform.system()}-{platform.release()}-{platform.machine()}",
            "python_version": platform.python_version(),
            "logical_cpus": os.cpu_count(),
            "models": sorted({c.model for c in cases}),
            "suite_wall_seconds": suite_wall_s,
            "trace_file": str(TRACES_FILE.relative_to(REPO_ROOT)),
        },
        "summary": {
            "total_traces": total_traces,
            "healthy_count": len(per_class[FailureClass.HEALTHY.value]),
            "failure_count": total_traces - len(per_class[FailureClass.HEALTHY.value]),
            "silent_200_failures": silent_200_total,
            "total_spans_exported": sum(r["span_count"] for r in enriched_traces),
            "total_live_cost_usd": round(sum(r["cost_usd"] for r in enriched_traces), 8),
        },
        "calibration": {
            "baseline_input_tokens": engine.config.baseline_input_tokens,
            "baseline_cost_usd": engine.config.baseline_cost_usd,
            "max_similarity_threshold": engine.config.max_similarity_threshold,
            "tool_repeat_threshold": engine.config.tool_repeat_threshold,
            "input_token_spike_multiplier": engine.config.input_token_spike_multiplier,
        },
        "baseline_metrics": {
            **base_bin,
            "root_cause_accuracy": round(base_rca_exact / total_traces, 4),
            "culprit_span_accuracy": 0.0,
            "silent_200_caught": base_silent_caught,
            "silent_200_catch_rate": round(
                base_silent_caught / silent_200_total if silent_200_total else 0.0, 4
            ),
        },
        "otel_metrics": {
            **otel_bin,
            "root_cause_accuracy": round(otel_rca_exact / total_traces, 4),
            "culprit_span_accuracy": round(otel_culprit_exact / total_traces, 4),
            "silent_200_caught": otel_silent_caught,
            "silent_200_catch_rate": round(
                otel_silent_caught / silent_200_total if silent_200_total else 0.0, 4
            ),
        },
        "instrumentation_overhead": overhead,
        "per_class_breakdown": breakdown,
        "traces": enriched_traces,
    }

    RESULTS_FILE.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    print(f"\nSaved live benchmark results to {RESULTS_FILE}")
    print(
        f"Baseline F1={results['baseline_metrics']['f1']:.3f} | "
        f"OTel F1={results['otel_metrics']['f1']:.3f} | "
        f"OTel RCA={results['otel_metrics']['root_cause_accuracy']*100:.1f}% | "
        f"Silent-200 caught: Base={base_silent_caught}/{silent_200_total}, "
        f"OTel={otel_silent_caught}/{silent_200_total} | "
        f"Overhead={overhead['overhead_per_span_ms']:.4f} ms/span"
    )


if __name__ == "__main__":
    main()
