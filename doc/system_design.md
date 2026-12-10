# System Design: LLM Observability (OpenTelemetry Spans + Trace-Only RCA)

## 1. Problem Statement: Silent-200 Failures in LLM Pipelines

Traditional web-API monitoring watches HTTP status codes, uncaught exceptions, latency SLAs, and response payload length. That catches transport outages and 5xx crashes, but it is blind to three failure modes common in production RAG and tool-using LLM pipelines:

1. **Stale or misrouted vector index (`BAD_RETRIEVAL_STALE_INDEX`):** Retrieval queries hit an unindexed or wrong namespace, return near-zero cosine similarity and empty `doc_ids`, and the LLM smoothly hallucinates a plausible 650-character answer over `HTTP 200 OK`.
2. **Ambiguous tool retry loops (`AGENT_TOOL_LOOP`):** A downstream tool wrapper returns an ambiguous non-500 retryable payload; the agent burns steps and latency calling the same tool with identical arguments before falling back to partial context and answering over `HTTP 200 OK`.
3. **Prompt template regression (`PROMPT_REGRESSION_TOKEN_BLOAT`):** A prompt refactor injects redundant governance text or duplicated retrieved chunks into the prompt. Input tokens jump 3x–10x and spend explodes silently while every response remains fluent and `HTTP 200 OK`.

> **Why Traces Instead of Just Metrics?** Three standard Prometheus metrics (an empty-retrieval counter, an input-token histogram keyed by `prompt_version`, and a tool-steps histogram) would also flag all 15 planted failures in aggregate. The defensible value of distributed spans is **per-request causal localization** — correlating retrieval score, tool retry hash, prompt template version, TTFT, and upstream model inside the same request tree without logging user-facing response prose or stdout transcripts.

---

## 2. Architecture & Data Flow

![Architecture Diagram](architecture.svg)

### Trace-Only Isolation Boundary (and Its Exact Scope)

`SpanRecord` in [`src/llm_obs/telemetry.py`](../src/llm_obs/telemetry.py) uses Pydantic `ConfigDict(extra="forbid")` on top-level span fields and omits response prose, prompt bodies, and stdout logs. `TraceDiagnosticsEngine` in [`src/llm_obs/diagnostics.py`](../src/llm_obs/diagnostics.py) consumes only `SpanRecord` sequences or assembled `TraceTree` objects parsed from `live_otel_traces.jsonl`.

**Honest boundary caveat:** `extra="forbid"` prevents unexpected top-level keys on `SpanRecord`, but `attributes: dict[str, Any]` is an open map by design (as required by OTel attributes). In the committed `v0` live dataset, `rag.query` still stores raw query text for workbench readability — in a regulated production deployment, `rag.query` must be replaced with a keyed hash (`rag.query_hash`) or gated behind an explicit PII redaction processor before export.

### 2.1 OpenTelemetry GenAI Semantic Conventions Compliance Matrix

The committed `bench/results/live_otel_traces.jsonl` uses our **`v0` recorded schema** (135 spans across 30 live runs, preserved verbatim for reproducibility). The table below audits every emitted span and attribute against the **OpenTelemetry GenAI Semantic Conventions (Development, target `v1.37+`)**:

| Category | Emitted in `v0` Recorded JSONL | Status vs. OTel GenAI SemConv | Production Target (`v1` Migration) |
| --- | --- | --- | --- |
| **Compliant Spec Keys (6)** | `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.agent.name`, `http.response.status_code` | **Compliant** | Retain verbatim; attach `schema_url` on `Resource` |
| **Deprecated Spec Keys (2)** | `gen_ai.system = "huggingface_router"`, `deployment.environment` | **Deprecated / non-registered value** | Migrate to `gen_ai.provider.name` and `deployment.environment.name` |
| **Unnamespaced / Alias Keys (3)** | `tool.name`, `user_id`, `session_id` | **Spec equivalents exist** | Migrate to `gen_ai.tool.name` (+ `gen_ai.tool.call.id`), `user.id`, `gen_ai.conversation.id` |
| **Reserved-Namespace Custom Keys (4)** | `gen_ai.usage.cost_usd`, `gen_ai.usage.total_input_tokens`, `gen_ai.usage.total_output_tokens`, `gen_ai.usage.total_cost_usd` | **Non-standard keys inside reserved `gen_ai.*` namespace** | Move to application namespace `llm_obs.usage.cost_usd` / `llm_obs.usage.total_*` |
| **Span Naming & Kinds (3)** | `agent.run` (`SERVER`), `tool.execute` (`CLIENT`), `llm.call` (`CLIENT`) | **Custom names & kinds** (benchmark has no HTTP server boundary) | Rename to `invoke_agent {gen_ai.agent.name}` (`INTERNAL`), `execute_tool {gen_ai.tool.name}` (`INTERNAL`), `chat {gen_ai.request.model}` (`CLIENT`) |
| **Missing Required / High-Value Spec Keys** | *(absent in `v0`)* | **Gap** | Emit `gen_ai.operation.name` (`invoke_agent` / `execute_tool` / `chat`), `gen_ai.response.finish_reasons` (critical for catching `length` truncation), `gen_ai.request.max_tokens`, `gen_ai.response.id`, `error.type` |
| **Span Status on Faults** | All 135 `v0` spans export `status_code=OK` (including 20 `AMBIGUOUS_PROBE_TIMEOUT` tool spans) | **Gap** | Set `StatusCode.ERROR` + `error.type` on non-ok tool executions |
| **Custom Pipeline Extensions (Documented)** | `rag.max_similarity`, `rag.mean_similarity`, `rag.index_version`, `rag.namespace`, `rag.doc_ids`, `rag.latency_ms`, `tool.args_hash`, `tool.status`, `tool.retry_attempt`, `tool.error_code`, `llm.ttft_ms`, `llm.prompt_version`, `prompt.template_version`, `agent.steps` | **Legitimate custom extensions** | Keep under `rag.*` / `llm_obs.*`; replace raw `rag.query` with `rag.query_hash` in prod |

**Additional transport/context notes:**
- **In-process trace context:** The benchmark uses OTel's 32-hex `trace_id` / 16-hex `span_id` format within a single Python process; no W3C `traceparent` HTTP header injection/extraction crosses process boundaries yet.
- **Private JSONL vs. OTLP:** `JSONLSpanExporter` writes a flat Pydantic `SpanRecord` JSONL format for deterministic local diffs and offline tests, not OTLP/JSON (`ExportTraceServiceRequest`). Shipping to Tempo, Jaeger, Honeycomb, or Datadog requires swapping in `OTLPSpanExporter` (gRPC/HTTP).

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
    Note over RAG: Healthy: sim 0.44..0.71, index_v3_prod<br/>Fault A: sim=0.0, index_v0_stale, doc_ids=[]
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

## 4. Trace-Only Diagnostics Rules, Calibration & Threshold Sensitivity

### Transductive Batch Calibration vs. Production Baselining

`TraceDiagnosticsEngine.calibrated_from_traces(traces)` computes the median of `gen_ai.usage.input_tokens` (`281.5`) and pooled `cost_usd` (`$0.00009264`) across all `llm.call` spans in the unlabeled batch (cold-start fallback: `400.0` tokens if no spans are present).

**Three critical calibration tradeoffs to understand before deploying to production:**
1. **Transductive vs. rolling baseline & the 50% breakdown flip:** In this benchmark, the engine calibrates on the same 30-trace batch it scores (25 non-bloat, 5 bloated = 16.7% contamination, well under the median's 50% breakdown point). In production, once a bad canary crosses **50% traffic** inside a rolling calibration window, the regression *becomes* the baseline and healthy traces look anomalously cheap. Production systems must pin baselines to a **known-good reference cohort** (previous release SHA or control canary) with a minimum sample floor (e.g., `n >= 30`, otherwise emit `INSUFFICIENT_BASELINE`).
2. **Pooled cost medians fail across heterogeneous models and providers:** On the live 30-trace dataset:
   - `meta-llama/Llama-3.1-8B-Instruct` non-bloat (n=16): median `199.0` tokens, cost range `$0.000009 – $0.000114` (**~12x provider spread** across DeepInfra, Amazon Bedrock, and CoreWeave).
   - `Qwen/Qwen2.5-72B-Instruct` non-bloat (n=9): median `289.0` tokens, cost range `$0.000088 – $0.000183`.
   - As a result, a bloated Llama call on Groq (`fault-c-prompt-bloat-01`, `2,978` tokens = `10.58x` baseline) costs `$0.000161` — cheaper than a healthy Qwen-72B call (`$0.000183`) and only `1.74x` the pooled median. Production baselines must be **keyed by `(gen_ai.request.model, prompt.template_version, route)`**, never pooled globally.
3. **Hardcoded magic numbers & wide empirical gaps:** On the 30 live traces, every configured threshold sits inside a wide empty gap:
   - `rag.max_similarity < 0.35`: observed values are five at `0.0000` and twenty-five in `[0.3901, 0.7140]` (healthy min `0.4444`). Raising the cutoff to `0.41` causes **3 false positives** (`fault-b-tool-loop-05`, `fault-b-tool-loop-03`, `fault-c-prompt-bloat-04`). Moreover, `0.35` is tightly coupled to the TF-IDF cosine retriever; dense embeddings require re-calibration.
   - `tool_repeat_threshold = 3`: observed repeat counts are strictly `{1, 4}`, so thresholds `2`, `3`, and `4` are indistinguishable here.
   - `input_token_spike_multiplier = 3.0`: non-bloat tokens span `134–391` (`0.48x–1.39x` median) while bloated traces span `2,962–3,073` (`10.52x–10.92x`); any multiplier in `(1.39x, 10.52x]` produces the exact same confusion matrix.
   - Primary vs. secondary findings: `diagnose_trace` evaluates detectors in fixed priority order (`retrieval -> tool -> bloat`) and sets `findings[0]` as primary, preserving additional findings in `secondary_findings`. That is a deterministic rule priority, not causal graph inference.

### Deterministic Rule Evaluation

1. **`BAD_RETRIEVAL_STALE_INDEX`** (inspects `rag.retrieve`): Triggers if `rag.max_similarity < 0.35` or `len(rag.doc_ids) == 0`; corroborates index drift against `expected_index_prefix` (`index_v3`).
2. **`AGENT_TOOL_LOOP`** (inspects `tool.execute`): Groups sibling `tool.execute` spans by `tool.args_hash` (16-hex SHA-256 of canonical `(tool_name, sorted_args)`) and triggers when any hash repeats `>= 3` times.
3. **`PROMPT_REGRESSION_TOKEN_BLOAT`** (inspects `llm.call`): Triggers when `gen_ai.usage.input_tokens >= 3.0 * baseline_input_tokens`.

---

## 5. Failure Analysis: Where Trace-Only Diagnostics Fail

| Mode | Concrete Production Scenario | Why Current Engine Fails | Production Mitigation |
| --- | --- | --- | --- |
| **False Negative** | **High-similarity outdated/poisoned runbook** (`rag.max_similarity = 0.71`) | Cosine similarity measures topical overlap, not factual freshness or authority | Emit `rag.doc_age_days` / `rag.corpus_commit_sha` and validate freshness policy |
| **False Negative** | **Hallucination despite good retrieval** | Span attributes are identical to a healthy trace | Attach async groundedness / citation-overlap eval score as a trace event or span attribute (out of scope for synchronous span-only rules) |
| **False Negative** | **Silent response truncation (`finish_reason=length`)** | Token count stays flat or drops; `v0` omits `gen_ai.response.finish_reasons` | Export `gen_ai.response.finish_reasons` and `gen_ai.request.max_tokens`; alert on `length` |
| **False Negative** | **Prompt injection inside retrieved chunk** (+40 tokens) | Token delta is ~14%, far below `3.0x` | Dedicated input/output guardrail classifier span (`guardrail.check`) |
| **False Negative** | **Semantic tool loop with mutated arguments** (`limit=10`, `limit=11`, or timestamped args) | Each step produces a distinct `tool.args_hash` | Track per-tool call count (`tool.name`) + canonicalized schema-stripped arg similarity |
| **False Negative** | **Multi-call cumulative bloat or cross-trace loops** | Planner/executor makes 5 calls of `2.2x` tokens (11x total), or loops across HTTP requests | Aggregate token/cost invariants at `agent.run` and `gen_ai.conversation.id` session level |
| **False Negative** | **Fail-open missing telemetry** (streaming client disconnect before usage chunk) | Missing attrs default to `max_similarity=1.0`, `input_tokens=0`, `http_status=200` -> `HEALTHY` | Treat missing required GenAI attributes as `TELEMETRY_INCOMPLETE` / `UNKNOWN`, never `HEALTHY` |
| **False Positive** | **Legitimate polling / idempotent retry / fan-out** | `get_job_status(job_id)` x5 or transient 503 retry repeats identical `tool.args_hash` | Allowlist idempotent polling tools via `tool.is_polling=true` or distinguish `status=pending` vs `ambiguous_retry` |
| **False Positive** | **Legitimately long user input or valid abstention** | 4k-token pasted stack trace trips `3x` token rule; out-of-scope refusal has `doc_ids=[]` | Separate `prompt.system_tokens` from `prompt.user_tokens`; record `agent.abstained=true` |
| **False Positive** | **Blue/green index migration (`index_v4_prod`)** | Hardcoded `expected_index_prefix="index_v3"` flags valid new index | Drive expected index version from deployment config / feature-flag attribute, not static code |
| **Pipeline Hazard** | **Async fan-out orphan spans (`asyncio.gather` / worker threads)** | Missing OTel context attach creates detached roots; `TraceTree` assumes single-root tree | Explicitly propagate `context.attach(context.get_current())` and flag multi-root / orphan traces |

---

## 6. Instrumentation Overhead & Production Scaling Tradeoffs

### Local Benchmark Numbers (and Honest Accounting)

Measured via `measure_span_overhead(iterations=500)` comparing `TracerProvider + SimpleSpanProcessor(JSONLSpanExporter)` against `NoOpTracerProvider` on identical 4-span traces (`2,000` spans total):

- **NoOp baseline (500 traces / 2,000 spans):** `6.794 ms`
- **Full OTel SDK + synchronous JSONL export (500 traces / 2,000 spans):** `192.450 ms`
- **Overhead per trace (4 spans):** **`0.3713 ms`** (`371.3 µs/trace` = **`0.0184%`** of the `2,022.39 ms` mean healthy live request)
- **Overhead per span:** **`0.0928 ms`** (`92.8 µs/span` = **`0.0046%`** of a `2,022.39 ms` live request; single-core synchronous ceiling `~10,776 spans/sec/core`)
- **Recorded payload footprint:** `120,926 bytes / 135 spans` = **`895.7 B/span`** (`~4.0 KB` per 4-span trace, `~6.3 KB` per 7-span tool-loop trace)

**What this microbenchmark does and does NOT measure:**
- **Does measure:** Single-threaded local CPU + synchronous disk append overhead of `SimpleSpanProcessor(JSONLSpanExporter)` on constant-cardinality 4-span traces.
- **Does NOT measure:** Multi-run variance (`p50`/`p99`), GC pause attribution (the NoOp batch is warmed before timing while the SDK batch is not), multi-threaded lock contention (note that `JSONLSpanExporter.export()` reopens the file under a `threading.Lock` on every span on the request thread, which would block an `asyncio` event loop or serialize worker threads under load), or the production `BatchSpanProcessor(OTLPSpanExporter)` cost profile (protobuf/gzip serialization CPU, heap footprint, and silent span drops when the default `2,048`-span export queue overflows).

### Production Collector, Tail-Sampling & Cardinality Architecture

- **Exporter swap:** Replace `SimpleSpanProcessor(JSONLSpanExporter)` with `BatchSpanProcessor(OTLPSpanExporter)` exporting to an OpenTelemetry Collector, and alert on SDK queue-drop telemetry (e.g., `otel.sdk.processor.span.processed` with `error.type=queue_full` per OTel SDK self-monitoring conventions).
- **Tail-based sampling realities:** Because silent-200 failures only materialize after child spans complete, head-based sampling drops incidents blindly. However, the OTel Collector `tail_sampling` processor evaluates **static per-trace policies** — it cannot dynamically compute `input_tokens > 3x P50` inside the sampler itself. Production tail-sampling requires:
  1. **Trace-ID-affine load balancing** (`loadbalancing` exporter) so all spans of a `trace_id` land on the same Collector replica.
  2. **Pre-stamped anomaly attributes or static numeric thresholds** (e.g., keep 100% if `rag.max_similarity < 0.35`, `agent.steps > 4`, or `gen_ai.usage.input_tokens > 1500`; probabilistic 5–10% on healthy traces).
  3. **Memory & decision-window budgeting:** Slow tool-loop traces that exceed `decision_wait` get evicted/truncated before the final `llm.call` arrives — the exact traces you need most.
  4. **Unsampled metric baselines:** Never compute token/cost medians downstream of a 5–10% healthy tail-sampler (which over-represents failures and biases the median upward). Compute baselines from an upstream **span-metrics connector** or unsampled metrics pipeline.
- **Attribute cardinality & PII hygiene:** High-cardinality attributes are tolerated in trace storage (at the cost of bytes and inverted-index size), but they cause **metric cardinality explosions** if a span-metrics connector promotes them to Prometheus labels. Never promote `user.id`, `rag.doc_ids`, or `rag.query` to metric dimensions; hash or strip `rag.query` before export to prevent PII leakage.
