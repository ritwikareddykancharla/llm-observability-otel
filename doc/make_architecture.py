"""Generate doc/architecture.excalidraw for LLM Observability (OpenTelemetry + Trace-Only RCA)."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from excal import (  # noqa: E402
    BG_BLUE,
    BG_GRAY,
    BG_GREEN,
    BG_ORANGE,
    BG_RED,
    BG_VIOLET,
    BG_YELLOW,
    GRAY,
    RED,
    STROKE_BLUE,
    STROKE_GREEN,
    STROKE_VIOLET,
    STROKE_YELLOW,
    Diagram,
)


def main() -> None:
    d = Diagram()
    d.title(
        "LLM Observability — OpenTelemetry Traces & Trace-Only RCA Engine",
        "W3C GenAI spans across RAG + Tools + LLM; diagnostics inspect ONLY exported OTel spans (zero prose)",
    )

    # Row 1: Instrumented RAG + Tool Agent Pipeline
    d.group(40, 108, 1200, 198, "1. Instrumented Agent Pipeline (opentelemetry-sdk · W3C trace_id / span_id)")

    d.box(
        "req",
        64,
        156,
        154,
        112,
        "SRE Query\nPOST /agent/run\nHTTP 200 OK",
        bg=BG_GRAY,
    )
    d.box(
        "root",
        266,
        156,
        196,
        112,
        "agent.run (root)\nuser_id, session_id\nprompt.template_ver\ntotal_cost_usd",
        bg=BG_BLUE,
        stroke=STROKE_BLUE,
        size=15,
    )
    d.box(
        "rag",
        512,
        142,
        208,
        66,
        "rag.retrieve\nmax_sim, doc_ids, index_ver",
        bg=BG_GREEN,
        stroke=STROKE_GREEN,
        size=14,
    )
    d.box(
        "tool",
        512,
        222,
        208,
        66,
        "tool.execute (1..N)\nargs_hash, status, retry",
        bg=BG_VIOLET,
        stroke=STROKE_VIOLET,
        size=14,
    )
    d.box(
        "llm",
        780,
        156,
        214,
        112,
        "llm.call (gen_ai.*)\ninput/output tokens\ncost_usd, ttft_ms\nprompt_version",
        bg=BG_YELLOW,
        stroke=STROKE_YELLOW,
        size=15,
    )
    d.box(
        "hf",
        1050,
        156,
        166,
        112,
        "HF Router (Live)\nLlama-3.1-8B\nQwen2.5-72B\nSSE + Usage",
        bg=BG_ORANGE,
        stroke=STROKE_YELLOW,
        size=15,
    )

    d.arrow([(218, 212), (266, 212)], start="req", end="root")
    d.arrow([(462, 175), (512, 175)], start="root", end="rag")
    d.arrow([(462, 255), (512, 255)], start="root", end="tool")
    d.arrow([(720, 175), (750, 175), (750, 198), (780, 198)], start="rag", end="llm")
    d.arrow([(720, 255), (750, 255), (750, 228), (780, 228)], start="tool", end="llm")
    d.arrow([(994, 212), (1050, 212)], start="llm", end="hf", label="SSE", label_at=(1008, 190))

    # Row 2: Export Boundary, Assembly, and Baseline Contrast
    d.box(
        "exporter",
        64,
        362,
        252,
        96,
        "JSONLSpanExporter\nW3C spans only (no prose)\nlive_otel_traces.jsonl",
        bg=BG_BLUE,
        stroke=STROKE_BLUE,
        size=15,
    )
    d.box(
        "tree",
        374,
        362,
        252,
        96,
        "TraceTree Assembler\nSpanRecord (extra=forbid)\nWaterfall offsets & paths",
        bg=BG_BLUE,
        stroke=STROKE_BLUE,
        size=15,
    )
    d.box(
        "engine",
        684,
        362,
        252,
        96,
        "TraceDiagnosticsEngine\nMedian token calibration\n4-class RCA + culprit_span",
        bg=BG_GREEN,
        stroke=STROKE_GREEN,
        size=15,
    )
    d.box(
        "baseline",
        994,
        362,
        222,
        96,
        "Baseline Monitor\nHTTP 200 + len/error\nMisses silent-200 faults",
        bg=BG_GRAY,
        stroke=GRAY,
        dashed=True,
        size=15,
    )

    d.arrow(
        [(364, 268), (364, 330), (190, 330), (190, 362)],
        start="root",
        end="exporter",
        label="OTel span stream",
        label_at=(202, 310),
    )
    d.arrow([(316, 410), (374, 410)], start="exporter", end="tree")
    d.arrow([(626, 410), (684, 410)], start="tree", end="engine")
    d.arrow(
        [(1133, 268), (1133, 362)],
        start="hf",
        end="baseline",
        label="HTTP 200 text",
        label_at=(1028, 326),
        color=GRAY,
        dashed=True,
    )

    # Row 3: 3 Silent-200 Fault Detectors + Waterfall Inspector UI
    d.group(40, 496, 1200, 210, "2. Trace-Only Fault Classifiers & Inspector UI")

    d.box(
        "fa",
        64,
        566,
        264,
        120,
        "Failure A: Stale Index\nBAD_RETRIEVAL_STALE_INDEX\nrag.max_similarity < 0.35\nCulprit: rag.retrieve",
        bg=BG_RED,
        stroke=RED,
        size=14,
    )
    d.box(
        "fb",
        356,
        566,
        264,
        120,
        "Failure B: Tool Retry Loop\nAGENT_TOOL_LOOP\nsame tool.args_hash >= 3x\nCulprit: tool.execute",
        bg=BG_RED,
        stroke=RED,
        size=14,
    )
    d.box(
        "fc",
        648,
        566,
        264,
        120,
        "Failure C: Prompt Bloat\nPROMPT_REGRESSION_BLOAT\ninput_tokens >= 3x median\nCulprit: llm.call",
        bg=BG_RED,
        stroke=RED,
        size=14,
    )
    d.box(
        "ui",
        966,
        566,
        250,
        120,
        "FastAPI + Waterfall UI\n/v1/traces · /v1/diagnose\nCulprit spans in red\nBaseline vs OTel table",
        bg=BG_BLUE,
        stroke=STROKE_BLUE,
        size=14,
    )

    # Clean orthogonal fan-out from engine at x=780..830 (well right of group label)
    d.arrow(
        [(776, 458), (776, 536), (196, 536), (196, 566)],
        start="engine",
        end="fa",
        color=RED,
    )
    d.arrow(
        [(802, 458), (802, 548), (488, 548), (488, 566)],
        start="engine",
        end="fb",
        color=RED,
    )
    d.arrow(
        [(828, 458), (828, 566)],
        start="engine",
        end="fc",
        color=RED,
    )
    d.arrow(
        [(912, 626), (966, 626)],
        start="fc",
        end="ui",
        label="RCA",
        label_at=(924, 604),
    )

    out = Path(__file__).resolve().parent / "architecture.excalidraw"
    d.save(str(out))
    print(f"Wrote {out}")


if __name__ == "__main__":
    main()
