"""Live Hugging Face Inference Router LLM client instrumented with OTel GenAI spans.

Calls `https://router.huggingface.co/v1/chat/completions` with streaming enabled
(`stream=True`, `stream_options={"include_usage": True}`) so `llm.ttft_ms` (time to first
content token), `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, and
`gen_ai.usage.cost_usd` reflect real upstream execution.
"""

from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass
from typing import Any, Protocol

import httpx
from opentelemetry.trace import SpanKind, Status, StatusCode, Tracer

from llm_obs.telemetry import (
    ATTR_GEN_AI_COST_USD,
    ATTR_GEN_AI_INPUT_TOKENS,
    ATTR_GEN_AI_OUTPUT_TOKENS,
    ATTR_GEN_AI_REQUEST_MODEL,
    ATTR_GEN_AI_RESPONSE_MODEL,
    ATTR_GEN_AI_SYSTEM,
    ATTR_HTTP_STATUS,
    ATTR_LLM_LATENCY_MS,
    ATTR_LLM_PROMPT_VERSION,
    ATTR_LLM_STREAM,
    ATTR_LLM_TTFT_MS,
)

DEFAULT_HF_ROUTER_URL = "https://router.huggingface.co/v1/chat/completions"
DEFAULT_MODEL = "meta-llama/Llama-3.1-8B-Instruct"
SECONDARY_MODEL = "Qwen/Qwen2.5-72B-Instruct"

# Fallback USD per 1M tokens when an upstream provider omits `usage.cost`.
MODEL_PRICING_PER_1M: dict[str, tuple[float, float]] = {
    "meta-llama/llama-3.1-8b-instruct": (0.05, 0.08),
    "qwen/qwen2.5-72b-instruct": (0.23, 0.40),
    "qwen/qwen-2.5-72b-instruct": (0.23, 0.40),
}


def estimate_cost_usd(model: str, input_tokens: int, output_tokens: int) -> float:
    """Compute fallback USD cost from token counts and model rate card."""
    in_rate, out_rate = MODEL_PRICING_PER_1M.get(model.lower(), (0.10, 0.20))
    cost = (input_tokens / 1_000_000.0) * in_rate + (output_tokens / 1_000_000.0) * out_rate
    return round(cost, 8)


@dataclass(frozen=True)
class LLMCallResult:
    content: str
    request_model: str
    response_model: str
    input_tokens: int
    output_tokens: int
    cost_usd: float
    ttft_ms: float
    latency_ms: float
    http_status_code: int
    prompt_version: str
    provider: str = "huggingface_router"


class LLMClientProtocol(Protocol):
    def complete(
        self,
        messages: list[dict[str, str]],
        model: str,
        prompt_version: str,
        tracer: Tracer,
        *,
        max_tokens: int = 160,
        temperature: float = 0.1,
    ) -> LLMCallResult: ...


class HFRouterLLMClient:
    """Real streaming HTTP client for Hugging Face Inference Router."""

    def __init__(
        self,
        token: str | None = None,
        base_url: str = DEFAULT_HF_ROUTER_URL,
        timeout_seconds: float = 60.0,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self.token = token if token is not None else os.environ.get("HF_TOKEN", "")
        self.base_url = base_url
        self.timeout_seconds = timeout_seconds
        self.transport = transport

    def complete(
        self,
        messages: list[dict[str, str]],
        model: str,
        prompt_version: str,
        tracer: Tracer,
        *,
        max_tokens: int = 160,
        temperature: float = 0.1,
    ) -> LLMCallResult:
        if not self.token and self.transport is None:
            raise RuntimeError(
                "HF_TOKEN environment variable is required for live HF Inference Router calls."
            )

        headers = {
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
        }
        payload: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "stream": True,
            "stream_options": {"include_usage": True},
        }

        with tracer.start_as_current_span("llm.call", kind=SpanKind.CLIENT) as span:
            span.set_attribute(ATTR_GEN_AI_SYSTEM, "huggingface_router")
            span.set_attribute(ATTR_GEN_AI_REQUEST_MODEL, model)
            span.set_attribute(ATTR_LLM_PROMPT_VERSION, prompt_version)
            span.set_attribute(ATTR_LLM_STREAM, True)

            t0 = time.perf_counter()
            first_token_ms: float | None = None
            chunks: list[str] = []
            usage: dict[str, Any] = {}
            response_model = model
            provider = "huggingface_router"
            status_code = 0

            with (
                httpx.Client(timeout=self.timeout_seconds, transport=self.transport) as client,
                client.stream("POST", self.base_url, headers=headers, json=payload) as resp,
            ):
                status_code = resp.status_code
                if status_code != 200:
                    body = resp.read().decode("utf-8", errors="replace")[:300]
                    latency_ms = round((time.perf_counter() - t0) * 1000.0, 3)
                    span.set_attribute(ATTR_HTTP_STATUS, status_code)
                    span.set_attribute(ATTR_LLM_LATENCY_MS, latency_ms)
                    span.set_status(Status(StatusCode.ERROR, f"HTTP {status_code}"))
                    raise RuntimeError(f"HF Router HTTP {status_code}: {body}")

                for raw_line in resp.iter_lines():
                    if not raw_line:
                        continue
                    line = raw_line.strip()
                    if not line.startswith("data:"):
                        continue
                    data_str = line[5:].strip()
                    if data_str == "[DONE]":
                        break
                    try:
                        evt = json.loads(data_str)
                    except json.JSONDecodeError:
                        continue
                    if evt.get("model"):
                        response_model = str(evt["model"])
                    if evt.get("provider"):
                        provider = str(evt["provider"])
                    if evt.get("usage"):
                        usage = evt["usage"]
                    choices = evt.get("choices") or []
                    if choices:
                        delta = choices[0].get("delta") or {}
                        text_piece = delta.get("content") or ""
                        if text_piece:
                            if first_token_ms is None:
                                first_token_ms = round((time.perf_counter() - t0) * 1000.0, 3)
                            chunks.append(text_piece)

            latency_ms = round((time.perf_counter() - t0) * 1000.0, 3)
            ttft_ms = first_token_ms if first_token_ms is not None else latency_ms
            content = "".join(chunks).strip()

            input_tokens = int(usage.get("prompt_tokens") or 0)
            output_tokens = int(usage.get("completion_tokens") or 0)
            if input_tokens == 0:
                # Fallback token approximation only if an upstream stream omits usage.
                joined_prompt = " ".join(m["content"] for m in messages)
                input_tokens = max(1, int(len(joined_prompt.split()) * 1.35))
            if output_tokens == 0:
                output_tokens = max(1, int(len(content.split()) * 1.35))

            upstream_cost = usage.get("cost")
            if isinstance(upstream_cost, (int, float)) and upstream_cost > 0:
                cost_usd = round(float(upstream_cost), 8)
            else:
                cost_usd = estimate_cost_usd(response_model, input_tokens, output_tokens)

            span.set_attribute(ATTR_GEN_AI_RESPONSE_MODEL, response_model)
            span.set_attribute(ATTR_GEN_AI_INPUT_TOKENS, input_tokens)
            span.set_attribute(ATTR_GEN_AI_OUTPUT_TOKENS, output_tokens)
            span.set_attribute(ATTR_GEN_AI_COST_USD, cost_usd)
            span.set_attribute(ATTR_LLM_TTFT_MS, ttft_ms)
            span.set_attribute(ATTR_LLM_LATENCY_MS, latency_ms)
            span.set_attribute(ATTR_HTTP_STATUS, status_code)
            span.set_status(Status(StatusCode.OK))

            return LLMCallResult(
                content=content,
                request_model=model,
                response_model=response_model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cost_usd=cost_usd,
                ttft_ms=ttft_ms,
                latency_ms=latency_ms,
                http_status_code=status_code,
                prompt_version=prompt_version,
                provider=provider,
            )


class OfflineTestLLMClient:
    """Deterministic offline LLM client used ONLY by unit/integration tests in CI."""

    def __init__(self, latency_ms: float = 4.0) -> None:
        self.latency_ms = latency_ms

    def complete(
        self,
        messages: list[dict[str, str]],
        model: str,
        prompt_version: str,
        tracer: Tracer,
        *,
        max_tokens: int = 160,
        temperature: float = 0.1,
    ) -> LLMCallResult:
        with tracer.start_as_current_span("llm.call", kind=SpanKind.CLIENT) as span:
            t0 = time.perf_counter()
            joined = "\n".join(m["content"] for m in messages)
            # Realistic token count proportional to message word count (~1.33 tok/word).
            input_tokens = max(60, int(len(joined.split()) * 1.33))
            content = (
                "- Verify primary telemetry health and confirm active replication or pod limits.\n"
                "- Apply the documented runbook mitigation steps with bounded blast radius.\n"
                "- Monitor p99 latency, error budget burn, and alert recovery before closing."
            )
            output_tokens = int(len(content.split()) * 1.35)
            cost_usd = estimate_cost_usd(model, input_tokens, output_tokens)
            ttft_ms = round(max(1.5, self.latency_ms * 0.4), 3)
            latency_ms = round(max(self.latency_ms, (time.perf_counter() - t0) * 1000.0), 3)

            span.set_attribute(ATTR_GEN_AI_SYSTEM, "huggingface_router")
            span.set_attribute(ATTR_GEN_AI_REQUEST_MODEL, model)
            span.set_attribute(ATTR_GEN_AI_RESPONSE_MODEL, model)
            span.set_attribute(ATTR_GEN_AI_INPUT_TOKENS, input_tokens)
            span.set_attribute(ATTR_GEN_AI_OUTPUT_TOKENS, output_tokens)
            span.set_attribute(ATTR_GEN_AI_COST_USD, cost_usd)
            span.set_attribute(ATTR_LLM_PROMPT_VERSION, prompt_version)
            span.set_attribute(ATTR_LLM_TTFT_MS, ttft_ms)
            span.set_attribute(ATTR_LLM_LATENCY_MS, latency_ms)
            span.set_attribute(ATTR_LLM_STREAM, True)
            span.set_attribute(ATTR_HTTP_STATUS, 200)
            span.set_status(Status(StatusCode.OK))

            return LLMCallResult(
                content=content,
                request_model=model,
                response_model=model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cost_usd=cost_usd,
                ttft_ms=ttft_ms,
                latency_ms=latency_ms,
                http_status_code=200,
                prompt_version=prompt_version,
                provider="offline-test-client",
            )
