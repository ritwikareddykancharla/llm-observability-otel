# API & Telemetry Schema Reference

The FastAPI server (`llm_obs.server:app`) serves the static Trace Waterfall & Root-Cause Inspector at `/` and exposes JSON endpoints for inspecting live exported OTel traces, running stateless trace-only diagnostics, and triggering new traced agent runs.

```bash
uv run uvicorn llm_obs.server:app --host 127.0.0.1 --port 8000
```

---

## HTTP Endpoints

### `GET /health`

Returns server readiness and count of loaded W3C OpenTelemetry traces.

```json
{
  "status": "ok",
  "trace_file": "/path/to/bench/results/live_otel_traces.jsonl",
  "traces_loaded": 30,
  "benchmark_loaded": true
}
```

### `GET /v1/traces`

Lists exported traces with their unsupervised trace-only diagnosis summary.

**Query Parameters:**
- `classification` (optional): filter by `HEALTHY`, `BAD_RETRIEVAL_STALE_INDEX`, `AGENT_TOOL_LOOP`, or `PROMPT_REGRESSION_TOKEN_BLOAT`.
- `limit` (optional, default `100`, range `1..500`).

**Response (`200 OK`):**
```json
{
  "total": 30,
  "baseline_input_tokens_calibrated": 281.5,
  "traces": [
    {
      "trace_id": "466db19c07f086e0055ca5018f9e0ec3",
      "root_span_id": "d7387682b363bc46",
      "span_count": 4,
      "total_duration_ms": 2312.608,
      "total_cost_usd": 0.00001053,
      "http_status_code": 200,
      "silent_200_failure": true,
      "classification": "BAD_RETRIEVAL_STALE_INDEX",
      "is_failure": true,
      "culprit_span_id": "89d062c635915b01",
      "culprit_span_name": "rag.retrieve",
      "waterfall_path": "agent.run -> rag.retrieve",
      "model": "meta-llama/Llama-3.1-8B-Instruct",
      "query": "How do we execute a Patroni PostgreSQL primary switchover when replication lag spikes?",
      "prompt_version": "v1-concise",
      "input_tokens": 157,
      "max_similarity": 0.0,
      "baseline_detected": false,
      "ground_truth": "BAD_RETRIEVAL_STALE_INDEX"
    }
  ]
}
```

### `GET /v1/traces/{trace_id}`

Returns the full assembled `TraceTree` (including per-span `depth`, `offset_ms`, `waterfall_path`, and all OTel attributes), the `DiagnosisReport`, and matching benchmark metadata.

- Returns `404 Not Found` if `trace_id` is not present.

### `POST /v1/diagnose`

Stateless trace-only root-cause diagnostics endpoint. Accepts raw OTel `SpanRecord` objects (rejects unknown fields such as `response_text` with `422 Unprocessable Entity` via Pydantic `extra="forbid"`) and returns a `DiagnosisReport`.

**Request Body:**
```json
{
  "spans": [
    {
      "trace_id": "466db19c07f086e0055ca5018f9e0ec3",
      "span_id": "d7387682b363bc46",
      "parent_span_id": null,
      "name": "agent.run",
      "kind": "SERVER",
      "start_time_ns": 1796798050000000000,
      "end_time_ns": 1796798052312608000,
      "duration_ms": 2312.608,
      "status_code": "OK",
      "attributes": {
        "http.response.status_code": 200,
        "prompt.template_version": "v1-concise"
      }
    }
  ],
  "config": {
    "max_similarity_threshold": 0.35,
    "tool_repeat_threshold": 3,
    "input_token_spike_multiplier": 3.0,
    "baseline_input_tokens": 281.5
  }
}
```

### `POST /v1/agent/run`

Executes a live traced run through `ObservedRAGAgent` (requires `HF_TOKEN` when using the live `HFRouterLLMClient`), appends the exported W3C spans to `TRACE_FILE`, and immediately returns both the response and the trace-only diagnosis.

**Request Body:**
```json
{
  "query": "How do we perform a PostgreSQL primary failover with Patroni switchover?",
  "service": "payments-db",
  "tool_name": "check_service_health",
  "model": "meta-llama/Llama-3.1-8B-Instruct",
  "fault_mode": "HEALTHY"
}
```

Supported `fault_mode` values: `HEALTHY`, `BAD_RETRIEVAL_STALE_INDEX`, `AGENT_TOOL_LOOP`, `PROMPT_REGRESSION_TOKEN_BLOAT`.

### `GET /v1/benchmark`

Returns the recorded live 30-trace benchmark JSON from `bench/results/results.json`.

### `GET /architecture.svg`

Serves the rendered Excalidraw architecture SVG from `doc/architecture.svg`.

---

## Exported JSONL Span Schema (`bench/results/live_otel_traces.jsonl`)

Each line is one completed OpenTelemetry `SpanRecord`:

```json
{
  "trace_id": "5f58f7df6134604d7cb1377279ba8ae4",
  "span_id": "0ba457c308869186",
  "parent_span_id": "f4973309afc5013a",
  "name": "llm.call",
  "kind": "CLIENT",
  "start_time_ns": 1796798103112000000,
  "end_time_ns": 1796798104806660000,
  "duration_ms": 1694.66,
  "status_code": "OK",
  "status_description": null,
  "attributes": {
    "gen_ai.system": "huggingface_router",
    "gen_ai.request.model": "meta-llama/Llama-3.1-8B-Instruct",
    "gen_ai.response.model": "meta-llama/llama-3.1-8b-instruct",
    "gen_ai.usage.input_tokens": 2978,
    "gen_ai.usage.output_tokens": 149,
    "gen_ai.usage.cost_usd": 0.00016082,
    "llm.prompt_version": "v2-bloated",
    "llm.ttft_ms": 1167.867,
    "llm.latency_ms": 1694.64,
    "llm.stream": true,
    "http.response.status_code": 200
  },
  "events": [],
  "resource": {
    "service.name": "llm-observability-otel",
    "service.version": "0.1.0",
    "deployment.environment": "live-benchmark"
  }
}
```
