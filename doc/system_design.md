# System Design: LLM Observability (OpenTelemetry GenAI Traces + Trace-Only RCA)

## 1. Problem Statement: Silent-200 Failures in LLM Pipelines

Traditional API monitoring watches HTTP status codes, uncaught exceptions, latency SLAs, and response payload length. That catches transport outages and 5xx crashes, but it is structurally blind to the failure modes that dominate production RAG and tool-using LLM pipelines:

1. **Stale or misrouted vector index (`BAD_RETRIEVAL_STALE_INDEX`):** Retrieval queries hit an unindexed or wrong namespace, return near-zero cosine similarity and empty `doc_ids`, and the LLM smoothly hallucinates a plausible 600-character answer over `HTTP 200 OK`.
2. **Ambiguous tool retry loops (`AGENT_TOOL_LOOP`):** A downstream tool wrapper returns an ambiguous non-500 retryable payload; the agent burns steps and latency calling the exact same tool with identical arguments before falling back to partial context and answering over `HTTP 200 OK`.
3. **Prompt template regression (`PROMPT_REGRESSION_TOKEN_BLOAT`):** A bad prompt refactor injects redundant governance text or duplicated retrieved chunks into the prompt. Input tokens jump 3x–10x and spend explodes silently while every response remains fluent and `HTTP 200 OK`.

Inspecting raw LLM response prose or scattering `print(response)` statements through agent code fails at scale (PII leakage, high storage cost, unstructured logs, non-deterministic text parsing). Instead, every stage of the pipeline should emit structured **OpenTelemetry (`opentelemetry-sdk`) GenAI spans**, and root-cause diagnostics should operate **strictly on exported span trees**.

---

## 2. Architecture & Data Flow

![Architecture Diagram](architecture.svg)

### Strict Trace-Only Isolation Contract

`SpanRecord` in [`src/llm_obs/telemetry.py`](../src/llm_obs/telemetry.py) is defined with Pydantic `ConfigDict(extra="forbid")` and explicitly excludes response prose, prompt text, and stdout logs. `TraceDiagnosticsEngine` in [`src/llm_obs/diagnostics.py`](../src/llm_obs/diagnostics.py) accepts only `SpanRecord` sequences or assembled `TraceTree` objects parsed from `live_otel_traces.jsonl`. This makes it structurally impossible for the diagnostics engine to cheat by reading model output text.

### OpenTelemetry Span Hierarchy & GenAI Semantic Conventions

Every invocation of `ObservedRAGAgent.run()` produces a W3C-compliant trace (`trace_id`: 32 lowercase hex chars, `span_id`: 16 lowercase hex chars):

| Span Name | Kind | Parent | Key OTel Attributes |
| --- | --- | --- | --- |
| `agent.run` | `SERVER` | `None` (root) | `gen_ai.agent.name`, `user_id`, `session_id`, `prompt.template_version`, `agent.steps`, `gen_ai.usage.total_input_tokens`, `gen_ai.usage.total_output_tokens`, `gen_ai.usage.total_cost_usd`, `http.response.status_code` |
| `rag.retrieve` | `INTERNAL` | `agent.run` | `rag.query`, `rag.top_k`, `rag.max_similarity`, `rag.mean_similarity`, `rag.index_version`, `rag.namespace`, `rag.doc_ids`, `rag.latency_ms` |
| `tool.execute` | `CLIENT` | `agent.run` | `tool.name`, `tool.args_hash`, `tool.status`, `tool.retry_attempt`, `tool.latency_ms`, `tool.error_code` |
| `llm.call` | `CLIENT` | `agent.run` | `gen_ai.system`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cost_usd`, `llm.prompt_version`, `llm.ttft_ms`, `llm.latency_ms`, `llm.stream`, `http.response.status_code` |

---

## 3. Sequence Flows

### Healthy Trace vs. Planted Silent-200 Failures

```mermaid
sequenceDiagram
    participant Client as Caller / Bench
    participant Root as agent.run (OTel Root)
    participant RAG as rag.retrieve
    participant Tool as tool.execute
    participant LLM as llm.call (HF Router SSE)
    participant Exp as JSONLSpanExporter
    participant RCA as TraceDiagnosticsEngine

    Client->>Root: AgentRunRequest
    Root->>RAG: retrieve(query, namespace)
    Note over RAG: Healthy: sim>=0.35, index_v3_prod<br/>Fault A: sim=0.0, index_v0_stale, doc_ids=[]
    RAG-->>Root: chunks + rag.* attrs

    loop 1x Healthy / 4x Fault B (same args_hash)
        Root->>Tool: execute(tool_name, args)
        Note over Tool: Fault B: status=ambiguous_retry<br/>same tool.args_hash x4
        Tool-->>Root: payload + tool.* attrs
    end

    Root->>LLM: stream chat/completions (include_usage=true)
    Note over LLM: Healthy: v1-concise (~273 in_tok)<br/>Fault C: v2-bloated (~3,013 in_tok)
    LLM-->>Root: SSE tokens + real TTFT + usage + cost_usd

    Root-->>Client: HTTP 200 OK (all 4 scenarios)
    Root--)Exp: Completed ReadableSpans (NO prose)
    Exp--)RCA: load_traces_from_jsonl() -> TraceTree
    RCA-->>RCA: Classify + pinpoint culprit span_id
```

---

## 4. Trace-Only Diagnostics Rules & Unsupervised Calibration

### Unsupervised Baseline Calibration

Rather than hard-coding per-application prompt token limits, `TraceDiagnosticsEngine.calibrated_from_traces(traces)` computes the **robust median** of `gen_ai.usage.input_tokens` (and `gen_ai.usage.cost_usd`) across all `llm.call` spans in the unlabeled trace batch.

- On the live 30-trace dataset (where 25 traces use `v1-concise` and 5 traces use `v2-bloated`), the unsupervised median is **`281.5` input tokens** (and **`$0.00009264`** cost).
- Because the median has a 50% breakdown point, up to nearly half of a deployment canary could suffer prompt bloat without corrupting the baseline.

### Deterministic Rule Evaluation

For each `TraceTree`, the engine evaluates three independent span-level detectors and records both primary and secondary findings:

1. **`BAD_RETRIEVAL_STALE_INDEX`** (inspects `rag.retrieve`):
   - Triggers if `rag.max_similarity < 0.35` or `len(rag.doc_ids) == 0`.
   - Corroborates index drift when `rag.index_version` contains `stale` or diverges from `expected_index_prefix` (`index_v3`).
   - Pinpoints the `rag.retrieve` `span_id` and waterfall path `agent.run -> rag.retrieve`.

2. **`AGENT_TOOL_LOOP`** (inspects `tool.execute`):
   - Groups all `tool.execute` spans in the trace by `tool.args_hash` (16-hex SHA-256 of canonical `(tool_name, sorted_args)`).
   - Triggers when any `args_hash` repeats `>= 3` times (`tool_repeat_threshold = 3`).
   - Pinpoints the initiating `tool.execute` `span_id`, lists all looping `affected_span_ids`, sums cumulative tool latency burn, and extracts `tool.error_code` values.

3. **`PROMPT_REGRESSION_TOKEN_BLOAT`** (inspects `llm.call`):
   - Triggers when `gen_ai.usage.input_tokens >= 3.0 * baseline_input_tokens`.
   - Records exact input-token multiplier (`input_tokens / baseline_input_tokens`), cost multiplier (`cost_usd / baseline_cost_usd`), `llm.prompt_version`, and `llm.ttft_ms`.
   - Pinpoints the `llm.call` `span_id` and waterfall path `agent.run -> llm.call`.

---

## 5. Instrumentation Overhead & Production Tradeoffs

Benchmarked locally via `measure_span_overhead(iterations=500)` comparing `TracerProvider + SimpleSpanProcessor(JSONLSpanExporter)` against `NoOpTracerProvider` on identical 4-span traces:

- **NoOp baseline (500 traces / 2,000 spans):** `6.794 ms`
- **Full OTel SDK + synchronous JSONL export (500 traces / 2,000 spans):** `192.450 ms`
- **Overhead per trace (4 spans):** **`0.3713 ms`**
- **Overhead per span:** **`0.0928 ms`** (~0.018% of a ~2,022 ms live LLM agent request)

### Production Scaling Considerations

- **Exporter swap:** This repo uses `SimpleSpanProcessor(JSONLSpanExporter)` so every benchmark trace flushes synchronously and deterministically to JSONL. In high-QPS production services, swap in `BatchSpanProcessor(OTLPSpanExporter)` shipping to an OpenTelemetry Collector.
- **Tail-based sampling:** Because silent-200 failures cannot be identified until `rag.retrieve`, `tool.execute`, and `llm.call` finish, apply **tail-based sampling** at the OTel Collector (keep 100% of traces where `rag.max_similarity < 0.35`, `agent.steps > 4`, or `gen_ai.usage.input_tokens > 3x P50`, and sample healthy traces at 5–10%).
- **Cardinality hygiene:** Keep `tool.args_hash` (fixed 16-hex SHA-256) and `prompt.template_version` bounded; never attach raw prompt bodies, tool secrets, or PII as span attributes.
