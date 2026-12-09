"""Unit tests for retriever, tools, prompt registry, baseline monitor, and SSE LLM client."""

from __future__ import annotations

import json

import httpx

from bench.gen_dataset import build_dataset
from llm_obs.agent import FaultMode
from llm_obs.baseline import BaselineHTTPMonitor
from llm_obs.llm_client import DEFAULT_MODEL, HFRouterLLMClient
from llm_obs.prompts import PROMPT_V1_CONCISE, PROMPT_V2_BLOATED, build_messages
from llm_obs.retriever import RunbookRetriever
from llm_obs.telemetry import TelemetryRuntime
from llm_obs.tools import SREToolExecutor, compute_args_hash


def test_retriever_separates_healthy_and_stale_namespaces() -> None:
    retriever = RunbookRetriever()
    rt = TelemetryRuntime(enable_memory_collector=True)
    cases = build_dataset()

    for case in cases:
        if case.fault_mode == FaultMode.BAD_RETRIEVAL_STALE_INDEX.value:
            res = retriever.retrieve(case.query, rt.tracer, use_stale_index=True)
            assert res.max_similarity < 0.35, f"{case.case_id} stale sim too high: {res.max_similarity}"
            assert res.index_version == "index_v0_stale"
        else:
            res = retriever.retrieve(case.query, rt.tracer, use_stale_index=False)
            assert res.max_similarity >= 0.35, f"{case.case_id} sim too low: {res.max_similarity}"
            assert res.index_version == "index_v3_prod"
            assert len(res.doc_ids) >= 1

    rt.shutdown()


def test_tool_executor_hashes_args_and_emits_spans() -> None:
    rt = TelemetryRuntime(enable_memory_collector=True)
    executor = SREToolExecutor(loop_step_delay_ms=0.0)

    h1 = compute_args_hash("check_service_health", {"service": "payments-db", "window_minutes": 15})
    h2 = compute_args_hash("check_service_health", {"window_minutes": 15, "service": "payments-db"})
    assert h1 == h2
    assert len(h1) == 16

    ok_res = executor.execute("check_service_health", {"service": "payments-db"}, rt.tracer)
    assert ok_res.status == "ok"

    bad_res = executor.execute(
        "check_service_health",
        {"service": "payments-db"},
        rt.tracer,
        retry_attempt=3,
        inject_ambiguous_failure=True,
    )
    assert bad_res.status == "ambiguous_retry"
    assert bad_res.error_code == "AMBIGUOUS_PROBE_TIMEOUT"
    rt.shutdown()


def test_bloated_prompt_exceeds_3x_token_budget() -> None:
    retriever = RunbookRetriever()
    rt = TelemetryRuntime(enable_memory_collector=False)
    res = retriever.retrieve("PostgreSQL Patroni failover switchover", rt.tracer)
    rt.shutdown()

    v1 = build_messages("PostgreSQL Patroni failover?", res.chunks, {"status": "ok"}, PROMPT_V1_CONCISE)
    v2 = build_messages("PostgreSQL Patroni failover?", res.chunks, {"status": "ok"}, PROMPT_V2_BLOATED)

    v1_words = sum(len(m["content"].split()) for m in v1)
    v2_words = sum(len(m["content"].split()) for m in v2)
    assert v2_words / v1_words >= 3.5


def test_baseline_monitor_misses_silent_200_but_catches_500_and_empty() -> None:
    mon = BaselineHTTPMonitor()
    silent = mon.evaluate("t1", 200, "Verify replication lag and run patronictl switchover cleanly.")
    assert silent.is_failure is False

    err_500 = mon.evaluate("t2", 500, "Upstream error")
    assert err_500.is_failure is True

    empty = mon.evaluate("t3", 200, "ok")
    assert empty.is_failure is True

    kw = mon.evaluate("t4", 200, "Encountered Internal Server Error while processing your prompt.")
    assert kw.is_failure is True


def test_hf_router_client_streaming_sse_parser_offline() -> None:
    sse_payload = (
        b'data: {"id":"gen-1","model":"meta-llama/llama-3.1-8b-instruct","provider":"Groq",'
        b'"choices":[{"index":0,"delta":{"content":"Check "},"finish_reason":null}]}\n\n'
        b'data: {"id":"gen-1","model":"meta-llama/llama-3.1-8b-instruct","provider":"Groq",'
        b'"choices":[{"index":0,"delta":{"content":"Patroni lag."},"finish_reason":"stop"}]}\n\n'
        b'data: {"id":"gen-1","model":"meta-llama/llama-3.1-8b-instruct","provider":"Groq",'
        b'"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],'
        b'"usage":{"prompt_tokens":380,"completion_tokens":24,"total_tokens":404,"cost":0.000021}}\n\n'
        b"data: [DONE]\n\n"
    )

    def _handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode())
        assert body["stream"] is True
        assert body["stream_options"] == {"include_usage": True}
        return httpx.Response(200, content=sse_payload, headers={"content-type": "text/event-stream"})

    rt = TelemetryRuntime(enable_memory_collector=True)
    client = HFRouterLLMClient(token="hf-test-token", transport=httpx.MockTransport(_handler))
    result = client.complete(
        messages=[{"role": "user", "content": "hi"}],
        model=DEFAULT_MODEL,
        prompt_version=PROMPT_V1_CONCISE,
        tracer=rt.tracer,
    )
    rt.flush()
    assert result.content == "Check Patroni lag."
    assert result.input_tokens == 380
    assert result.output_tokens == 24
    assert result.cost_usd == 0.000021
    assert result.ttft_ms >= 0.0
    assert result.http_status_code == 200
    assert rt.memory_collector is not None
    spans = rt.memory_collector.spans
    assert len(spans) == 1
    assert spans[0].attributes["gen_ai.usage.input_tokens"] == 380
    assert spans[0].attributes["llm.prompt_version"] == PROMPT_V1_CONCISE
    rt.shutdown()
