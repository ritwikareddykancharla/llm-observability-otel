"""Deterministic TF-IDF cosine-similarity retriever instrumented with OpenTelemetry.

Maintains two index namespaces:
- `sre-runbooks` (`index_v3_prod`): up-to-date cloud/SRE runbooks covering databases,
  Kubernetes, networking, TLS, queues, caching, and observability.
- `legacy-office-archive-2021` (`index_v0_stale`): deliberately stale/misrouted namespace
  containing unrelated facilities documents so SRE queries naturally yield low cosine
  similarity (`rag.max_similarity < 0.35`) and empty/ungrounded retrieval sets.
"""

from __future__ import annotations

import math
import re
import time
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass

from opentelemetry.trace import SpanKind, Status, StatusCode, Tracer

from llm_obs.telemetry import (
    ATTR_RAG_DOC_IDS,
    ATTR_RAG_INDEX_VERSION,
    ATTR_RAG_LATENCY_MS,
    ATTR_RAG_MAX_SIMILARITY,
    ATTR_RAG_MEAN_SIMILARITY,
    ATTR_RAG_NAMESPACE,
    ATTR_RAG_QUERY,
    ATTR_RAG_TOP_K,
)

TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9_-]{1,}")
STOPWORDS = frozenset(
    {
        "the",
        "and",
        "for",
        "with",
        "that",
        "this",
        "from",
        "into",
        "when",
        "what",
        "how",
        "are",
        "our",
        "should",
        "can",
        "does",
        "during",
        "under",
        "after",
        "before",
        "about",
        "your",
        "have",
        "will",
    }
)


@dataclass(frozen=True)
class Document:
    doc_id: str
    title: str
    content: str
    namespace: str
    index_version: str


@dataclass(frozen=True)
class RetrievedChunk:
    doc_id: str
    title: str
    content: str
    similarity: float


@dataclass(frozen=True)
class RetrievalResult:
    query: str
    namespace: str
    index_version: str
    top_k: int
    chunks: list[RetrievedChunk]
    max_similarity: float
    mean_similarity: float
    doc_ids: list[str]
    latency_ms: float


HEALTHY_RUNBOOKS: tuple[Document, ...] = (
    Document(
        doc_id="runbook-pg-failover-01",
        title="PostgreSQL Primary Failover & Patroni Switchover",
        content=(
            "PostgreSQL primary failover runbook using Patroni and etcd consensus. "
            "Verify replication lag via pg_stat_replication before promoting standby replica. "
            "Run patronictl switchover --candidate pg-standby-02 and confirm PgBouncer pool "
            "reconnects cleanly within 5 seconds without split-brain writes."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-k8s-oomkill-02",
        title="Kubernetes Pod OOMKilled Exit Code 137 Triage",
        content=(
            "Kubernetes OOMKilled exit code 137 troubleshooting runbook. Inspect container "
            "memory limits, cgroup working set bytes, and JVM or Python RSS spikes via "
            "kubectl describe pod and container_memory_working_set_bytes. Increase memory "
            "requests and limits or enable heap profiling before rolling out a patch."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-redis-eviction-03",
        title="Redis Memory Fragmentation & Eviction Spike Mitigation",
        content=(
            "Redis cache eviction spike and high memory fragmentation mitigation runbook. "
            "Check INFO memory mem_fragmentation_ratio and evicted_keys counters. Confirm "
            "maxmemory-policy allkeys-lru is active, identify hot keys with redis-cli --hotkeys, "
            "and scale cluster shards if hit ratio drops below 92 percent."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-kafka-lag-04",
        title="Kafka Consumer Group Lag & Partition Rebalance Recovery",
        content=(
            "Apache Kafka consumer group lag and partition rebalance storm runbook. "
            "Inspect kafka-consumer-groups describe for stalled partitions and slow poll "
            "loops exceeding max.poll.interval.ms. Tune cooperative-sticky assignor, increase "
            "consumer replicas up to partition count, and check broker ISR shrink alerts."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-tls-cert-05",
        title="TLS Certificate Expiry & Cert-Manager Automated Rotation",
        content=(
            "TLS certificate expiry and cert-manager rotation runbook for ingress gateways. "
            "Verify ACME DNS-01 challenge status with kubectl describe certificate and "
            "certificaterequest. Force renewal by deleting stale secret only after validating "
            "staging issuer and confirming Envoy SDS reloads the new leaf certificate."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-envoy-retry-06",
        title="Envoy Upstream 503 Circuit Breaker & Retry Budget Tuning",
        content=(
            "Envoy proxy upstream 503 overflow and retry storm containment runbook. "
            "Check upstream_rq_pending_overflow and circuit_breakers thresholds in cluster config. "
            "Cap retry_budget to 20 percent of active requests, enforce per-try timeouts, "
            "and enable outlier detection to eject unhealthy endpoints quickly."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-grpc-deadline-07",
        title="gRPC DEADLINE_EXCEEDED Cascading Timeout Propagation",
        content=(
            "gRPC DEADLINE_EXCEEDED cascading timeout remediation runbook. Verify clients "
            "propagate context deadlines across downstream RPC hops and inspect tail p99 "
            "latency per method. Enable hedging only for idempotent read RPCs and add "
            "server-side concurrency limits to prevent queue saturation."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-etcd-compact-08",
        title="etcd MVCC Database Space Quota Alarm & Defragmentation",
        content=(
            "etcd NOSPACE alarm and MVCC database compaction runbook. Check endpoint status "
            "db size and revision history, run etcdctl compact followed by rolling etcdctl "
            "defrag one member at a time to preserve quorum, then clear alarm with disarm."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-dns-coredns-09",
        title="CoreDNS SERVFAIL & Conntrack Table Exhaustion Triage",
        content=(
            "CoreDNS SERVFAIL spikes and Linux nf_conntrack table exhaustion runbook. "
            "Inspect node dmesg for nf_conntrack table full dropping packet errors, enable "
            "NodeLocal DNSCache to cut UDP conntrack entries, and set ndots:2 in pod dnsConfig."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-s3-throttling-10",
        title="S3 503 SlowDown Prefix Throttling & Backoff Runbook",
        content=(
            "Object storage S3 503 SlowDown request rate throttling runbook. Distribute keys "
            "across hashed prefixes, enable adaptive exponential backoff with jitter in SDK "
            "clients, and batch small multipart uploads to stay within per-prefix QPS limits."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-pg-bloat-11",
        title="PostgreSQL Autovacuum Freeze & Transaction ID Wraparound",
        content=(
            "PostgreSQL transaction ID wraparound and autovacuum lag prevention runbook. "
            "Query age(datfrozenxid) across databases, terminate idle-in-transaction sessions "
            "blocking vacuum horizons, and raise autovacuum_vacuum_cost_limit on hot tables."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-bgp-failover-12",
        title="Multi-Region Anycast BGP Drain & Traffic Shifting",
        content=(
            "Multi-region edge traffic drain and Anycast BGP route withdrawal runbook. "
            "Validate target region headroom and database read-replica freshness before "
            "applying graceful BGP community drain, and watch global synthetic probe error rates."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-otel-collector-13",
        title="OpenTelemetry Collector Memory Limiter & Drop Recovery",
        content=(
            "OpenTelemetry Collector memory_limiter refused spans and queue overflow runbook. "
            "Verify batch processor send_batch_size and exporter sending_queue capacity. "
            "Enable tail-based sampling on error and slow traces to protect collector heap."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-ci-canary-14",
        title="Argo Rollouts Canary Error-Rate Auto-Rollback Procedure",
        content=(
            "Canary deployment error-rate regression and Argo Rollouts abort procedure. "
            "Compare canary vs stable p99 latency and HTTP 5xx ratio in Prometheus analysis "
            "template. Trigger argo rollouts abort to restore 100 percent stable weight immediately."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
    Document(
        doc_id="runbook-rate-limit-15",
        title="API Gateway Token-Bucket Rate Limiter Burst Configuration",
        content=(
            "API gateway token-bucket rate limiter 429 burst tuning runbook. Review per-tenant "
            "refill rate and burst capacity, verify Retry-After headers are returned cleanly, "
            "and separate critical health-check routes from tenant-scoped rate limit buckets."
        ),
        namespace="sre-runbooks",
        index_version="index_v3_prod",
    ),
)

STALE_ARCHIVE_DOCS: tuple[Document, ...] = (
    Document(
        doc_id="stale-cafeteria-2021-01",
        title="2021 Building Four Cafeteria Lunch Menu",
        content=(
            "Monday features roasted squash soup, sourdough sandwiches, and seasonal citrus salad. "
            "Espresso bar closes at three o'clock on Friday afternoons during summer hours."
        ),
        namespace="legacy-office-archive-2021",
        index_version="index_v0_stale",
    ),
    Document(
        doc_id="stale-parking-2021-02",
        title="Basement Garage Visitor Parking Stickers",
        content=(
            "Guests arriving by bicycle or sedan may request yellow cardboard dashboard hangers "
            "at the main lobby reception desk before noon on weekdays."
        ),
        namespace="legacy-office-archive-2021",
        index_version="index_v0_stale",
    ),
    Document(
        doc_id="stale-plants-2021-03",
        title="Indoor Atrium Fern Watering Schedule",
        content=(
            "Botanical contractors mist the hanging ferns and ficus planters every Tuesday morning. "
            "Please avoid placing coffee mugs on terracotta saucers near stairwell landings."
        ),
        namespace="legacy-office-archive-2021",
        index_version="index_v0_stale",
    ),
    Document(
        doc_id="stale-stationery-2021-04",
        title="Quarterly Supply Closet Paperclip & Notebook Reorder",
        content=(
            "Graph-ruled notebooks, pastel highlighters, and brass binder clips are stocked on the "
            "third shelf behind the mailroom postage scale."
        ),
        namespace="legacy-office-archive-2021",
        index_version="index_v0_stale",
    ),
    Document(
        doc_id="stale-shuttle-2021-05",
        title="Caltrain Commuter Van Departure Times",
        content=(
            "Morning commuter vans depart from the north plaza awning at quarter past seven "
            "and return from the railway depot every forty minutes until dusk."
        ),
        namespace="legacy-office-archive-2021",
        index_version="index_v0_stale",
    ),
)


def _tokenize(text: str) -> list[str]:
    return [tok for tok in TOKEN_RE.findall(text.lower()) if tok not in STOPWORDS]


class _TFIDFNamespaceIndex:
    """In-memory L2-normalized TF-IDF index for a single namespace."""

    def __init__(self, docs: Sequence[Document]) -> None:
        self.docs = list(docs)
        self.namespace = docs[0].namespace if docs else "empty"
        self.index_version = docs[0].index_version if docs else "unknown"
        self.idf: dict[str, float] = {}
        self.doc_vectors: list[dict[str, float]] = []
        self._build()

    def _build(self) -> None:
        n_docs = len(self.docs)
        df: Counter[str] = Counter()
        doc_tfs: list[Counter[str]] = []

        for doc in self.docs:
            # Repeat title tokens lightly so domain headings score cleanly.
            tokens = _tokenize(f"{doc.title} {doc.title} {doc.content}")
            tf = Counter(tokens)
            doc_tfs.append(tf)
            for term in tf:
                df[term] += 1

        self.idf = {
            term: math.log((n_docs + 1.0) / (freq + 1.0)) + 1.0
            for term, freq in df.items()
        }

        self.doc_vectors = []
        for tf in doc_tfs:
            vec = {term: (1.0 + math.log(count)) * self.idf[term] for term, count in tf.items()}
            norm = math.sqrt(sum(v * v for v in vec.values())) or 1.0
            self.doc_vectors.append({k: v / norm for k, v in vec.items()})

    def search(self, query: str, top_k: int = 3) -> list[RetrievedChunk]:
        q_tokens = _tokenize(query)
        if not q_tokens:
            return []
        q_tf = Counter(q_tokens)
        # Out-of-vocabulary query tokens receive standard unseen-term IDF weight so
        # off-topic queries against a stale namespace genuinely score near 0.0.
        default_idf = math.log((len(self.docs) + 1.0) / 1.0) + 1.0
        q_vec = {
            term: (1.0 + math.log(count)) * self.idf.get(term, default_idf)
            for term, count in q_tf.items()
        }
        q_norm = math.sqrt(sum(v * v for v in q_vec.values())) or 1.0
        q_unit = {k: v / q_norm for k, v in q_vec.items()}

        scored: list[tuple[float, Document]] = []
        for doc, d_vec in zip(self.docs, self.doc_vectors, strict=True):
            dot = sum(weight * d_vec.get(term, 0.0) for term, weight in q_unit.items())
            scored.append((round(dot, 4), doc))

        scored.sort(key=lambda item: (-item[0], item[1].doc_id))
        return [
            RetrievedChunk(
                doc_id=doc.doc_id,
                title=doc.title,
                content=doc.content,
                similarity=sim,
            )
            for sim, doc in scored[:top_k]
        ]


class RunbookRetriever:
    """Instrumented multi-namespace retriever supporting live stale-index fault injection."""

    def __init__(self, min_doc_similarity: float = 0.05) -> None:
        self.min_doc_similarity = min_doc_similarity
        self._indices: dict[str, _TFIDFNamespaceIndex] = {
            "sre-runbooks": _TFIDFNamespaceIndex(HEALTHY_RUNBOOKS),
            "legacy-office-archive-2021": _TFIDFNamespaceIndex(STALE_ARCHIVE_DOCS),
        }

    def retrieve(
        self,
        query: str,
        tracer: Tracer,
        *,
        top_k: int = 3,
        use_stale_index: bool = False,
    ) -> RetrievalResult:
        namespace = "legacy-office-archive-2021" if use_stale_index else "sre-runbooks"
        index = self._indices[namespace]

        with tracer.start_as_current_span("rag.retrieve", kind=SpanKind.INTERNAL) as span:
            t0 = time.perf_counter()
            raw_chunks = index.search(query, top_k=top_k)
            # Only return doc_ids that pass minimal lexical overlap; stale namespace hits
            # with zero similarity yield empty rag.doc_ids cleanly.
            kept_chunks = [c for c in raw_chunks if c.similarity >= self.min_doc_similarity]
            sims = [c.similarity for c in raw_chunks] or [0.0]
            max_sim = round(max(sims), 4)
            mean_sim = round(sum(sims) / len(sims), 4)
            doc_ids = [c.doc_id for c in kept_chunks]
            latency_ms = round((time.perf_counter() - t0) * 1000.0, 3)

            span.set_attribute(ATTR_RAG_QUERY, query)
            span.set_attribute(ATTR_RAG_TOP_K, top_k)
            span.set_attribute(ATTR_RAG_MAX_SIMILARITY, max_sim)
            span.set_attribute(ATTR_RAG_MEAN_SIMILARITY, mean_sim)
            span.set_attribute(ATTR_RAG_INDEX_VERSION, index.index_version)
            span.set_attribute(ATTR_RAG_NAMESPACE, namespace)
            span.set_attribute(ATTR_RAG_DOC_IDS, doc_ids)
            span.set_attribute(ATTR_RAG_LATENCY_MS, latency_ms)
            span.set_status(Status(StatusCode.OK))

            return RetrievalResult(
                query=query,
                namespace=namespace,
                index_version=index.index_version,
                top_k=top_k,
                chunks=kept_chunks,
                max_similarity=max_sim,
                mean_similarity=mean_sim,
                doc_ids=doc_ids,
                latency_ms=latency_ms,
            )
