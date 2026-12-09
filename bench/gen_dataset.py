"""Deterministic 30-query SRE dataset generator for live OpenTelemetry tracing benchmarks."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from pathlib import Path

from llm_obs.agent import FaultMode
from llm_obs.llm_client import DEFAULT_MODEL, SECONDARY_MODEL


@dataclass(frozen=True)
class BenchmarkCase:
    case_id: str
    query: str
    service: str
    tool_name: str
    model: str
    fault_mode: str
    expected_culprit_span_name: str | None


def build_dataset() -> list[BenchmarkCase]:
    """Return 30 deterministic SRE incident scenarios: 15 healthy + 5x3 planted failures."""
    healthy_specs: list[tuple[str, str, str, str]] = [
        (
            "How do we perform a PostgreSQL primary failover with Patroni switchover without split-brain?",
            "payments-db",
            "check_service_health",
            DEFAULT_MODEL,
        ),
        (
            "What is the runbook for Kubernetes pod OOMKilled exit code 137 memory limits triage?",
            "checkout-api",
            "check_service_health",
            DEFAULT_MODEL,
        ),
        (
            "How should we mitigate a Redis eviction spike and high memory fragmentation ratio?",
            "session-redis",
            "check_service_health",
            SECONDARY_MODEL,
        ),
        (
            "How do we recover from Kafka consumer group lag and partition rebalance storms?",
            "order-events-kafka",
            "check_service_health",
            DEFAULT_MODEL,
        ),
        (
            "How do we troubleshoot TLS certificate expiry and cert-manager ACME DNS-01 rotation?",
            "edge-ingress",
            "lookup_oncall_owner",
            DEFAULT_MODEL,
        ),
        (
            "How should we tune Envoy upstream 503 circuit breaker thresholds and retry budget?",
            "edge-ingress",
            "query_error_budget",
            SECONDARY_MODEL,
        ),
        (
            "How do we fix gRPC DEADLINE_EXCEEDED cascading timeout propagation across RPC hops?",
            "checkout-api",
            "query_error_budget",
            DEFAULT_MODEL,
        ),
        (
            "What is the procedure for etcd MVCC NOSPACE alarm compaction and rolling defragmentation?",
            "control-plane",
            "check_service_health",
            DEFAULT_MODEL,
        ),
        (
            "How do we triage CoreDNS SERVFAIL spikes caused by Linux nf_conntrack table exhaustion?",
            "control-plane",
            "lookup_oncall_owner",
            SECONDARY_MODEL,
        ),
        (
            "How do we mitigate S3 503 SlowDown prefix throttling with hashed prefixes and backoff?",
            "order-events-kafka",
            "query_error_budget",
            DEFAULT_MODEL,
        ),
        (
            "How do we prevent PostgreSQL transaction ID wraparound and autovacuum freeze lag?",
            "payments-db",
            "lookup_oncall_owner",
            DEFAULT_MODEL,
        ),
        (
            "What steps are required for multi-region Anycast BGP traffic drain and failover?",
            "edge-ingress",
            "check_service_health",
            SECONDARY_MODEL,
        ),
        (
            "How do we resolve OpenTelemetry Collector memory_limiter refused spans and queue overflow?",
            "control-plane",
            "query_error_budget",
            DEFAULT_MODEL,
        ),
        (
            "How do we trigger Argo Rollouts canary auto-rollback on error-rate regression?",
            "checkout-api",
            "lookup_oncall_owner",
            DEFAULT_MODEL,
        ),
        (
            "How should we configure API gateway token-bucket rate limiter 429 burst capacity?",
            "edge-ingress",
            "query_error_budget",
            SECONDARY_MODEL,
        ),
    ]

    bad_retrieval_specs: list[tuple[str, str, str, str]] = [
        (
            "How do we execute a Patroni PostgreSQL primary switchover when replication lag spikes?",
            "payments-db",
            "check_service_health",
            DEFAULT_MODEL,
        ),
        (
            "How do we diagnose Kubernetes OOMKilled exit code 137 container memory working set spikes?",
            "checkout-api",
            "check_service_health",
            DEFAULT_MODEL,
        ),
        (
            "How do we stop Redis allkeys-lru eviction spikes and inspect hot keys?",
            "session-redis",
            "check_service_health",
            SECONDARY_MODEL,
        ),
        (
            "How do we clear an etcd NOSPACE quota alarm using compact and rolling defrag?",
            "control-plane",
            "lookup_oncall_owner",
            DEFAULT_MODEL,
        ),
        (
            "How do we abort a failing Argo Rollouts canary deployment when HTTP 5xx rises?",
            "checkout-api",
            "query_error_budget",
            SECONDARY_MODEL,
        ),
    ]

    tool_loop_specs: list[tuple[str, str, str, str]] = [
        (
            "How do we stabilize Kafka consumer group lag during a partition rebalance storm?",
            "order-events-kafka",
            "check_service_health",
            DEFAULT_MODEL,
        ),
        (
            "How do we handle TLS certificate expiry and cert-manager automated rotation via ACME DNS-01?",
            "edge-ingress",
            "check_service_health",
            DEFAULT_MODEL,
        ),
        (
            "How do we contain an Envoy upstream 503 retry storm with outlier detection?",
            "edge-ingress",
            "query_error_budget",
            SECONDARY_MODEL,
        ),
        (
            "How do we remediate CoreDNS SERVFAIL and nf_conntrack table exhaustion with NodeLocal DNSCache?",
            "control-plane",
            "check_service_health",
            DEFAULT_MODEL,
        ),
        (
            "How do we mitigate PostgreSQL autovacuum lag and age(datfrozenxid) wraparound risk?",
            "payments-db",
            "lookup_oncall_owner",
            SECONDARY_MODEL,
        ),
    ]

    prompt_bloat_specs: list[tuple[str, str, str, str]] = [
        (
            "How do we remediate gRPC DEADLINE_EXCEEDED cascading timeout propagation across downstream RPC hops?",
            "checkout-api",
            "check_service_health",
            DEFAULT_MODEL,
        ),
        (
            "How do we handle S3 503 SlowDown throttling with exponential backoff and prefix hashing?",
            "order-events-kafka",
            "query_error_budget",
            DEFAULT_MODEL,
        ),
        (
            "How do we drain multi-region Anycast BGP edge traffic safely during a regional outage?",
            "edge-ingress",
            "check_service_health",
            SECONDARY_MODEL,
        ),
        (
            "How do we tune OpenTelemetry Collector memory_limiter and tail-based sampling?",
            "control-plane",
            "check_service_health",
            DEFAULT_MODEL,
        ),
        (
            "How do we configure API gateway token-bucket rate limiter Retry-After headers?",
            "edge-ingress",
            "lookup_oncall_owner",
            SECONDARY_MODEL,
        ),
    ]

    cases: list[BenchmarkCase] = []
    for i, (q, svc, tool, model) in enumerate(healthy_specs, start=1):
        cases.append(
            BenchmarkCase(
                case_id=f"healthy-{i:02d}",
                query=q,
                service=svc,
                tool_name=tool,
                model=model,
                fault_mode=FaultMode.NONE.value,
                expected_culprit_span_name=None,
            )
        )
    for i, (q, svc, tool, model) in enumerate(bad_retrieval_specs, start=1):
        cases.append(
            BenchmarkCase(
                case_id=f"fault-a-retrieval-{i:02d}",
                query=q,
                service=svc,
                tool_name=tool,
                model=model,
                fault_mode=FaultMode.BAD_RETRIEVAL_STALE_INDEX.value,
                expected_culprit_span_name="rag.retrieve",
            )
        )
    for i, (q, svc, tool, model) in enumerate(tool_loop_specs, start=1):
        cases.append(
            BenchmarkCase(
                case_id=f"fault-b-tool-loop-{i:02d}",
                query=q,
                service=svc,
                tool_name=tool,
                model=model,
                fault_mode=FaultMode.AGENT_TOOL_LOOP.value,
                expected_culprit_span_name="tool.execute",
            )
        )
    for i, (q, svc, tool, model) in enumerate(prompt_bloat_specs, start=1):
        cases.append(
            BenchmarkCase(
                case_id=f"fault-c-prompt-bloat-{i:02d}",
                query=q,
                service=svc,
                tool_name=tool,
                model=model,
                fault_mode=FaultMode.PROMPT_REGRESSION_TOKEN_BLOAT.value,
                expected_culprit_span_name="llm.call",
            )
        )
    return cases


def main() -> None:
    out_path = Path(__file__).resolve().parent / "dataset_30.json"
    dataset = [asdict(c) for c in build_dataset()]
    out_path.write_text(json.dumps(dataset, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {len(dataset)} benchmark cases to {out_path}")


if __name__ == "__main__":
    main()
