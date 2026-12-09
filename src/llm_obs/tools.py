"""Operational SRE tool executor instrumented with OpenTelemetry `tool.execute` spans.

Supports deterministic healthy tool execution as well as Failure B (`AGENT_TOOL_LOOP`),
where a misconfigured/flaky telemetry probe returns an ambiguous non-fatal payload causing
the agent to retry the exact same `tool.args_hash` multiple times before falling back.
"""

from __future__ import annotations

import hashlib
import json
import time
from dataclasses import dataclass
from typing import Any

from opentelemetry.trace import SpanKind, Status, StatusCode, Tracer

from llm_obs.telemetry import (
    ATTR_TOOL_ARGS_HASH,
    ATTR_TOOL_ERROR_CODE,
    ATTR_TOOL_LATENCY_MS,
    ATTR_TOOL_NAME,
    ATTR_TOOL_RETRY_ATTEMPT,
    ATTR_TOOL_STATUS,
)


@dataclass(frozen=True)
class ToolExecutionResult:
    tool_name: str
    args_hash: str
    status: str  # "ok" | "ambiguous_retry" | "error"
    retry_attempt: int
    latency_ms: float
    payload: dict[str, Any]
    error_code: str = ""


def compute_args_hash(tool_name: str, args: dict[str, Any]) -> str:
    """Compute a deterministic 16-hex SHA-256 fingerprint for `(tool_name, args)`."""
    canonical = json.dumps({"tool": tool_name, "args": args}, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


_SERVICE_CATALOG: dict[str, dict[str, Any]] = {
    "payments-db": {
        "status": "degraded",
        "primary": "pg-primary-01",
        "standby_lag_ms": 180,
        "oncall": "db-infra-primary",
        "error_budget_remaining_pct": 64.2,
    },
    "checkout-api": {
        "status": "warning",
        "recent_restarts": 4,
        "last_exit_code": 137,
        "oncall": "core-commerce-sre",
        "error_budget_remaining_pct": 51.0,
    },
    "session-redis": {
        "status": "degraded",
        "fragmentation_ratio": 1.82,
        "evicted_keys_per_min": 4200,
        "oncall": "caching-platform-sre",
        "error_budget_remaining_pct": 72.5,
    },
    "order-events-kafka": {
        "status": "degraded",
        "consumer_lag": 98400,
        "rebalances_15m": 7,
        "oncall": "streaming-infra-sre",
        "error_budget_remaining_pct": 58.3,
    },
    "edge-ingress": {
        "status": "healthy",
        "cert_days_remaining": 4,
        "upstream_503_pct": 0.4,
        "oncall": "edge-net-sre",
        "error_budget_remaining_pct": 89.1,
    },
    "control-plane": {
        "status": "warning",
        "etcd_db_gb": 7.6,
        "coredns_servfail_pct": 1.2,
        "oncall": "k8s-platform-sre",
        "error_budget_remaining_pct": 61.8,
    },
}


class SREToolExecutor:
    """Executes bounded operational tools and emits `tool.execute` OTel spans."""

    def __init__(self, loop_step_delay_ms: float = 12.0) -> None:
        self.loop_step_delay_ms = loop_step_delay_ms

    def execute(
        self,
        tool_name: str,
        args: dict[str, Any],
        tracer: Tracer,
        *,
        retry_attempt: int = 1,
        inject_ambiguous_failure: bool = False,
    ) -> ToolExecutionResult:
        args_hash = compute_args_hash(tool_name, args)

        with tracer.start_as_current_span("tool.execute", kind=SpanKind.CLIENT) as span:
            t0 = time.perf_counter()

            if inject_ambiguous_failure:
                # Simulate real network/probe delay on a misconfigured tool returning an
                # ambiguous retryable payload instead of a clean terminal error.
                if self.loop_step_delay_ms > 0:
                    time.sleep(self.loop_step_delay_ms / 1000.0)
                status = "ambiguous_retry"
                error_code = "AMBIGUOUS_PROBE_TIMEOUT"
                payload: dict[str, Any] = {
                    "ok": False,
                    "retryable": True,
                    "error_code": error_code,
                    "detail": (
                        "Telemetry probe returned partial snapshot without cursor; "
                        "caller should retry with identical arguments."
                    ),
                }
            else:
                status = "ok"
                error_code = ""
                service = str(args.get("service", "edge-ingress"))
                meta = _SERVICE_CATALOG.get(service, _SERVICE_CATALOG["edge-ingress"])
                if tool_name == "check_service_health":
                    payload = {"service": service, **meta}
                elif tool_name == "lookup_oncall_owner":
                    payload = {
                        "service": service,
                        "oncall_rotation": meta["oncall"],
                        "escalation_policy": f"ep-{meta['oncall']}",
                    }
                elif tool_name == "query_error_budget":
                    payload = {
                        "service": service,
                        "error_budget_remaining_pct": meta["error_budget_remaining_pct"],
                        "slo_window_days": 30,
                    }
                else:
                    payload = {"service": service, "status": meta["status"], "tool": tool_name}

            latency_ms = round((time.perf_counter() - t0) * 1000.0, 3)

            span.set_attribute(ATTR_TOOL_NAME, tool_name)
            span.set_attribute(ATTR_TOOL_ARGS_HASH, args_hash)
            span.set_attribute(ATTR_TOOL_STATUS, status)
            span.set_attribute(ATTR_TOOL_RETRY_ATTEMPT, retry_attempt)
            span.set_attribute(ATTR_TOOL_LATENCY_MS, latency_ms)
            if error_code:
                span.set_attribute(ATTR_TOOL_ERROR_CODE, error_code)
                span.add_event(
                    "tool.ambiguous_retry_payload",
                    {"tool.error_code": error_code, "tool.retry_attempt": retry_attempt},
                )
            # Even when returning an ambiguous retry payload, many wrappers leave OTel span
            # status OK/UNSET because the transport returned HTTP 200. Diagnostics rely on
            # `tool.args_hash` repetition + `tool.status` + `tool.retry_attempt`.
            span.set_status(Status(StatusCode.OK))

            return ToolExecutionResult(
                tool_name=tool_name,
                args_hash=args_hash,
                status=status,
                retry_attempt=retry_attempt,
                latency_ms=latency_ms,
                payload=payload,
                error_code=error_code,
            )
