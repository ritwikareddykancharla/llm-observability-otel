"""FastAPI server for the OpenTelemetry Trace Waterfall & Root-Cause Inspector."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from llm_obs.agent import AgentRunRequest, FaultMode, ObservedRAGAgent
from llm_obs.diagnostics import (
    DiagnosisReport,
    DiagnosticsConfig,
    TraceDiagnosticsEngine,
)
from llm_obs.llm_client import DEFAULT_MODEL, HFRouterLLMClient
from llm_obs.telemetry import (
    SpanRecord,
    TelemetryRuntime,
    TraceTree,
    load_traces_from_jsonl,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_TRACE_FILE = REPO_ROOT / "bench" / "results" / "live_otel_traces.jsonl"
DEFAULT_RESULTS_FILE = REPO_ROOT / "bench" / "results" / "results.json"
DEFAULT_UI_DIR = REPO_ROOT / "ui"
DEFAULT_ARCH_SVG = REPO_ROOT / "doc" / "architecture.svg"


class DiagnoseSpansRequest(BaseModel):
    spans: list[SpanRecord] = Field(min_length=1)
    config: DiagnosticsConfig | None = None


class LiveRunPayload(BaseModel):
    query: str = Field(min_length=3)
    service: str = "payments-db"
    tool_name: str = "check_service_health"
    user_id: str = "inspector-demo"
    session_id: str = "sess-ui"
    model: str = DEFAULT_MODEL
    fault_mode: FaultMode = FaultMode.NONE


def create_app(
    trace_file: Path | str | None = None,
    results_file: Path | str | None = None,
    ui_dir: Path | str | None = None,
    arch_svg: Path | str | None = None,
    llm_client: Any | None = None,
) -> FastAPI:
    app = FastAPI(
        title="LLM Observability — OpenTelemetry Trace-Only Diagnostics",
        version="0.1.0",
        description=(
            "Inspect W3C OpenTelemetry GenAI span waterfalls and diagnose silent-200 "
            "LLM production failures using strictly span telemetry."
        ),
    )

    resolved_trace_file = Path(
        trace_file or os.environ.get("TRACE_FILE", str(DEFAULT_TRACE_FILE))
    )
    resolved_results_file = Path(
        results_file or os.environ.get("BENCH_RESULTS_FILE", str(DEFAULT_RESULTS_FILE))
    )
    resolved_ui_dir = Path(ui_dir or DEFAULT_UI_DIR)
    resolved_arch_svg = Path(arch_svg or DEFAULT_ARCH_SVG)

    def _load_all() -> tuple[list[TraceTree], TraceDiagnosticsEngine]:
        traces = load_traces_from_jsonl(resolved_trace_file)
        engine = TraceDiagnosticsEngine.calibrated_from_traces(traces)
        return traces, engine

    def _load_benchmark_meta() -> dict[str, Any]:
        if not resolved_results_file.exists():
            return {}
        return json.loads(resolved_results_file.read_text(encoding="utf-8"))

    @app.get("/health")
    def health() -> dict[str, Any]:
        traces, _ = _load_all()
        return {
            "status": "ok",
            "trace_file": str(resolved_trace_file),
            "traces_loaded": len(traces),
            "benchmark_loaded": resolved_results_file.exists(),
        }

    @app.get("/v1/benchmark")
    def get_benchmark() -> dict[str, Any]:
        data = _load_benchmark_meta()
        if not data:
            raise HTTPException(status_code=404, detail="Benchmark results not found.")
        return data

    @app.get("/v1/traces")
    def list_traces(
        classification: str | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=500),
    ) -> dict[str, Any]:
        traces, engine = _load_all()
        bench_data = _load_benchmark_meta()
        per_trace_meta: dict[str, dict[str, Any]] = {
            row["trace_id"]: row for row in bench_data.get("traces", []) if "trace_id" in row
        }

        items: list[dict[str, Any]] = []
        for tree in traces:
            diag = engine.diagnose_trace(tree)
            if classification and diag.classification.value != classification:
                continue
            root = tree.root_span()
            root_attrs = root.attributes if root else {}
            rag_span = next((s for s in tree.spans if s.name == "rag.retrieve"), None)
            llm_span = next((s for s in tree.spans if s.name == "llm.call"), None)
            meta = per_trace_meta.get(tree.trace_id, {})
            items.append(
                {
                    "trace_id": tree.trace_id,
                    "root_span_id": tree.root_span_id,
                    "span_count": len(tree.spans),
                    "total_duration_ms": tree.total_duration_ms,
                    "total_cost_usd": diag.total_cost_usd,
                    "http_status_code": diag.http_status_code,
                    "silent_200_failure": diag.silent_200_failure,
                    "classification": diag.classification.value,
                    "is_failure": diag.is_failure,
                    "culprit_span_id": diag.culprit_span_id,
                    "culprit_span_name": diag.culprit_span_name,
                    "waterfall_path": diag.waterfall_path,
                    "model": (
                        llm_span.attributes.get("gen_ai.request.model")
                        if llm_span
                        else "unknown"
                    ),
                    "query": (
                        rag_span.attributes.get("rag.query") if rag_span else ""
                    ),
                    "prompt_version": root_attrs.get("prompt.template_version", "unknown"),
                    "input_tokens": (
                        llm_span.attributes.get("gen_ai.usage.input_tokens", 0)
                        if llm_span
                        else 0
                    ),
                    "max_similarity": (
                        rag_span.attributes.get("rag.max_similarity") if rag_span else None
                    ),
                    "baseline_detected": meta.get("baseline_is_failure", False),
                    "ground_truth": meta.get("ground_truth"),
                }
            )

        return {
            "total": len(items),
            "baseline_input_tokens_calibrated": engine.config.baseline_input_tokens,
            "traces": items[:limit],
        }

    @app.get("/v1/traces/{trace_id}")
    def get_trace_detail(trace_id: str) -> dict[str, Any]:
        traces, engine = _load_all()
        tree = next((t for t in traces if t.trace_id == trace_id), None)
        if tree is None:
            raise HTTPException(status_code=404, detail=f"Trace '{trace_id}' not found.")
        diag = engine.diagnose_trace(tree)
        bench_data = _load_benchmark_meta()
        meta = next(
            (row for row in bench_data.get("traces", []) if row.get("trace_id") == trace_id),
            None,
        )
        return {
            "trace": tree.model_dump(),
            "diagnosis": diag.model_dump(),
            "benchmark_record": meta,
        }

    @app.post("/v1/diagnose", response_model=DiagnosisReport)
    def diagnose_spans(payload: DiagnoseSpansRequest) -> DiagnosisReport:
        if payload.config is not None:
            engine = TraceDiagnosticsEngine(payload.config)
        else:
            traces, engine = _load_all()
            if not traces:
                engine = TraceDiagnosticsEngine()
        return engine.diagnose_spans(payload.spans)

    @app.post("/v1/agent/run")
    def run_traced_agent(payload: LiveRunPayload) -> dict[str, Any]:
        client = llm_client or HFRouterLLMClient()
        runtime = TelemetryRuntime(
            jsonl_path=resolved_trace_file,
            enable_memory_collector=True,
        )
        try:
            agent = ObservedRAGAgent(llm_client=client)
            result = agent.run(
                AgentRunRequest(
                    query=payload.query,
                    service=payload.service,
                    tool_name=payload.tool_name,
                    user_id=payload.user_id,
                    session_id=payload.session_id,
                    model=payload.model,
                    fault_mode=payload.fault_mode,
                ),
                runtime.tracer,
            )
            runtime.flush()
            tree = (
                runtime.memory_collector.get_trace(result.trace_id)
                if runtime.memory_collector
                else None
            )
            all_traces, engine = _load_all()
            diag = (
                engine.diagnose_trace(tree)
                if tree is not None
                else None
            )
            return {
                "trace_id": result.trace_id,
                "http_status_code": result.http_status_code,
                "answer": result.answer,
                "model": result.model,
                "prompt_version": result.prompt_version,
                "total_cost_usd": result.total_cost_usd,
                "diagnosis": diag.model_dump() if diag else None,
                "total_traces_stored": len(all_traces),
            }
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        finally:
            runtime.shutdown()

    @app.get("/architecture.svg")
    def get_architecture_svg() -> FileResponse:
        if not resolved_arch_svg.exists():
            raise HTTPException(status_code=404, detail="Architecture SVG not found.")
        return FileResponse(resolved_arch_svg, media_type="image/svg+xml")

    @app.get("/architecture.excalidraw")
    def get_architecture_excalidraw() -> FileResponse:
        excal_path = resolved_arch_svg.with_suffix(".excalidraw")
        if not excal_path.exists():
            excal_path = resolved_ui_dir / "architecture.excalidraw"
        if not excal_path.exists():
            raise HTTPException(status_code=404, detail="Architecture Excalidraw file not found.")
        return FileResponse(excal_path, media_type="application/json")

    if resolved_ui_dir.exists():
        app.mount("/static", StaticFiles(directory=str(resolved_ui_dir)), name="static")
        ui_data_dir = resolved_ui_dir / "data"
        if ui_data_dir.exists():
            app.mount("/data", StaticFiles(directory=str(ui_data_dir)), name="ui-data")

        @app.get("/styles.css")
        def get_root_styles() -> FileResponse:
            css_file = resolved_ui_dir / "styles.css"
            if not css_file.exists():
                raise HTTPException(status_code=404, detail="styles.css not found.")
            return FileResponse(css_file, media_type="text/css")

        @app.get("/app.js")
        def get_root_app_js() -> FileResponse:
            js_file = resolved_ui_dir / "app.js"
            if not js_file.exists():
                raise HTTPException(status_code=404, detail="app.js not found.")
            return FileResponse(js_file, media_type="application/javascript")

    @app.get("/", response_class=HTMLResponse)
    def index() -> HTMLResponse:
        index_file = resolved_ui_dir / "index.html"
        if not index_file.exists():
            return HTMLResponse("<h1>LLM Observability Inspector</h1>")
        return HTMLResponse(index_file.read_text(encoding="utf-8"))

    return app


app = create_app()
