"""Trace-Only Root-Cause Diagnostics Engine for OpenTelemetry LLM agent traces.

Design invariant:
    This module inspects ONLY structured OpenTelemetry spans (`SpanRecord` / `TraceTree`).
    It never reads LLM output prose, chat transcripts, or application stdout logs.
    Every failure classification, culprit `span_id`, waterfall path, and remediation pointer
    is derived strictly from OTel GenAI and pipeline span attributes.
"""

from __future__ import annotations

import statistics
from collections import Counter
from collections.abc import Sequence
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, Field

from llm_obs.telemetry import (
    ATTR_GEN_AI_COST_USD,
    ATTR_GEN_AI_INPUT_TOKENS,
    ATTR_GEN_AI_OUTPUT_TOKENS,
    ATTR_GEN_AI_REQUEST_MODEL,
    ATTR_HTTP_STATUS,
    ATTR_LLM_PROMPT_VERSION,
    ATTR_LLM_TTFT_MS,
    ATTR_PROMPT_TEMPLATE_VERSION,
    ATTR_RAG_DOC_IDS,
    ATTR_RAG_INDEX_VERSION,
    ATTR_RAG_LATENCY_MS,
    ATTR_RAG_MAX_SIMILARITY,
    ATTR_RAG_MEAN_SIMILARITY,
    ATTR_RAG_NAMESPACE,
    ATTR_TOOL_ARGS_HASH,
    ATTR_TOOL_ERROR_CODE,
    ATTR_TOOL_LATENCY_MS,
    ATTR_TOOL_NAME,
    ATTR_TOOL_RETRY_ATTEMPT,
    ATTR_TOOL_STATUS,
    ATTR_TOTAL_COST_USD,
    SpanRecord,
    TraceTree,
)


class FailureClass(StrEnum):
    HEALTHY = "HEALTHY"
    BAD_RETRIEVAL_STALE_INDEX = "BAD_RETRIEVAL_STALE_INDEX"
    AGENT_TOOL_LOOP = "AGENT_TOOL_LOOP"
    PROMPT_REGRESSION_TOKEN_BLOAT = "PROMPT_REGRESSION_TOKEN_BLOAT"


class DiagnosticsConfig(BaseModel):
    """Thresholds for trace-only OTel anomaly detection."""

    max_similarity_threshold: float = 0.35
    tool_repeat_threshold: int = 3
    input_token_spike_multiplier: float = 3.0
    baseline_input_tokens: float = 400.0
    baseline_cost_usd: float | None = None
    expected_index_prefix: str = "index_v3"


class AnomalyFinding(BaseModel):
    classification: FailureClass
    severity: str
    confidence: float
    culprit_span_id: str
    culprit_span_name: str
    affected_span_ids: list[str]
    waterfall_path: str
    anomalous_attributes: dict[str, Any]
    evidence: list[str]
    remediation: str


class DiagnosisReport(BaseModel):
    """Structured root-cause diagnosis computed strictly from OTel spans."""

    trace_id: str
    classification: FailureClass
    is_failure: bool
    severity: str
    confidence: float
    culprit_span_id: str | None = None
    culprit_span_name: str | None = None
    affected_span_ids: list[str] = Field(default_factory=list)
    waterfall_path: str | None = None
    anomalous_attributes: dict[str, Any] = Field(default_factory=dict)
    evidence: list[str] = Field(default_factory=list)
    remediation: str
    secondary_findings: list[AnomalyFinding] = Field(default_factory=list)
    http_status_code: int = 200
    silent_200_failure: bool = False
    total_duration_ms: float = 0.0
    total_cost_usd: float = 0.0
    span_count: int = 0


class TraceDiagnosticsEngine:
    """Classifies LLM agent traces and pinpoints culprit spans using ONLY OTel telemetry."""

    def __init__(self, config: DiagnosticsConfig | None = None) -> None:
        self.config = config or DiagnosticsConfig()

    @classmethod
    def calibrated_from_traces(
        cls,
        traces: Sequence[TraceTree],
        *,
        max_similarity_threshold: float = 0.35,
        tool_repeat_threshold: int = 3,
        input_token_spike_multiplier: float = 3.0,
    ) -> TraceDiagnosticsEngine:
        """Calibrate baseline token & cost medians directly from unlabeled OTel traces.

        Uses the robust median of `gen_ai.usage.input_tokens` across all `llm.call` spans
        so up to 49% bloated traces cannot distort the baseline.
        """
        input_tokens_samples: list[float] = []
        cost_samples: list[float] = []
        for tree in traces:
            for sp in tree.spans:
                if sp.name == "llm.call":
                    in_tok = sp.attributes.get(ATTR_GEN_AI_INPUT_TOKENS)
                    if isinstance(in_tok, (int, float)) and in_tok > 0:
                        input_tokens_samples.append(float(in_tok))
                    cost = sp.attributes.get(ATTR_GEN_AI_COST_USD)
                    if isinstance(cost, (int, float)) and cost > 0:
                        cost_samples.append(float(cost))

        baseline_tokens = (
            round(statistics.median(input_tokens_samples), 2)
            if input_tokens_samples
            else 400.0
        )
        baseline_cost = (
            round(statistics.median(cost_samples), 8) if cost_samples else None
        )
        return cls(
            DiagnosticsConfig(
                max_similarity_threshold=max_similarity_threshold,
                tool_repeat_threshold=tool_repeat_threshold,
                input_token_spike_multiplier=input_token_spike_multiplier,
                baseline_input_tokens=baseline_tokens,
                baseline_cost_usd=baseline_cost,
            )
        )

    def diagnose_spans(self, spans: Sequence[SpanRecord]) -> DiagnosisReport:
        """Diagnose a single trace from raw `SpanRecord` objects (zero prose/logs)."""
        if not spans:
            raise ValueError("Cannot diagnose empty span sequence")
        trace_id = spans[0].trace_id
        tree = TraceTree.from_spans(trace_id, spans)
        return self.diagnose_trace(tree)

    def diagnose_trace(self, tree: TraceTree) -> DiagnosisReport:
        """Run all trace-only failure detectors against an assembled OTel `TraceTree`."""
        findings: list[AnomalyFinding] = []

        retrieval_finding = self._detect_bad_retrieval(tree)
        if retrieval_finding is not None:
            findings.append(retrieval_finding)

        tool_loop_finding = self._detect_tool_loop(tree)
        if tool_loop_finding is not None:
            findings.append(tool_loop_finding)

        bloat_finding = self._detect_prompt_bloat(tree)
        if bloat_finding is not None:
            findings.append(bloat_finding)

        root = tree.root_span()
        root_attrs = root.attributes if root else {}
        http_status = int(root_attrs.get(ATTR_HTTP_STATUS, 200))
        total_cost = float(root_attrs.get(ATTR_TOTAL_COST_USD, 0.0))
        if total_cost == 0.0:
            total_cost = round(
                sum(
                    float(sp.attributes.get(ATTR_GEN_AI_COST_USD, 0.0))
                    for sp in tree.spans
                    if sp.name == "llm.call"
                ),
                8,
            )

        if not findings:
            return DiagnosisReport(
                trace_id=tree.trace_id,
                classification=FailureClass.HEALTHY,
                is_failure=False,
                severity="INFO",
                confidence=0.98,
                culprit_span_id=None,
                culprit_span_name=None,
                affected_span_ids=[],
                waterfall_path=tree.path_for(root.span_id) if root else None,
                anomalous_attributes={},
                evidence=[
                    "All OTel span invariants passed: retrieval similarity >= threshold, "
                    "no repeated tool.args_hash loops, and prompt input tokens within baseline."
                ],
                remediation="No action required.",
                secondary_findings=[],
                http_status_code=http_status,
                silent_200_failure=False,
                total_duration_ms=tree.total_duration_ms,
                total_cost_usd=round(total_cost, 8),
                span_count=len(tree.spans),
            )

        primary = findings[0]
        secondary = findings[1:]
        return DiagnosisReport(
            trace_id=tree.trace_id,
            classification=primary.classification,
            is_failure=True,
            severity=primary.severity,
            confidence=primary.confidence,
            culprit_span_id=primary.culprit_span_id,
            culprit_span_name=primary.culprit_span_name,
            affected_span_ids=primary.affected_span_ids,
            waterfall_path=primary.waterfall_path,
            anomalous_attributes=primary.anomalous_attributes,
            evidence=primary.evidence,
            remediation=primary.remediation,
            secondary_findings=secondary,
            http_status_code=http_status,
            silent_200_failure=(http_status == 200),
            total_duration_ms=tree.total_duration_ms,
            total_cost_usd=round(total_cost, 8),
            span_count=len(tree.spans),
        )

    def _detect_bad_retrieval(self, tree: TraceTree) -> AnomalyFinding | None:
        rag_spans = [sp for sp in tree.spans if sp.name == "rag.retrieve"]
        if not rag_spans:
            return None

        for sp in rag_spans:
            attrs = sp.attributes
            max_sim = float(attrs.get(ATTR_RAG_MAX_SIMILARITY, 1.0))
            mean_sim = float(attrs.get(ATTR_RAG_MEAN_SIMILARITY, max_sim))
            doc_ids = attrs.get(ATTR_RAG_DOC_IDS) or []
            index_version = str(attrs.get(ATTR_RAG_INDEX_VERSION, "unknown"))
            namespace = str(attrs.get(ATTR_RAG_NAMESPACE, "unknown"))
            latency_ms = float(attrs.get(ATTR_RAG_LATENCY_MS, sp.duration_ms))

            low_similarity = max_sim < self.config.max_similarity_threshold
            empty_docs = len(doc_ids) == 0
            stale_index = "stale" in index_version.lower() or (
                self.config.expected_index_prefix
                and not index_version.startswith(self.config.expected_index_prefix)
            )

            if low_similarity or empty_docs:
                evidence = [
                    f"rag.max_similarity={max_sim:.4f} is below threshold "
                    f"{self.config.max_similarity_threshold:.2f} (mean={mean_sim:.4f})."
                ]
                if empty_docs:
                    evidence.append("rag.doc_ids is empty (0 grounded documents passed cutoff).")
                if stale_index:
                    evidence.append(
                        f"rag.index_version='{index_version}' (namespace='{namespace}') "
                        f"diverges from expected '{self.config.expected_index_prefix}*'."
                    )

                return AnomalyFinding(
                    classification=FailureClass.BAD_RETRIEVAL_STALE_INDEX,
                    severity="HIGH",
                    confidence=0.99 if (low_similarity and (empty_docs or stale_index)) else 0.92,
                    culprit_span_id=sp.span_id,
                    culprit_span_name=sp.name,
                    affected_span_ids=[sp.span_id],
                    waterfall_path=tree.path_for(sp.span_id),
                    anomalous_attributes={
                        ATTR_RAG_MAX_SIMILARITY: max_sim,
                        ATTR_RAG_MEAN_SIMILARITY: mean_sim,
                        ATTR_RAG_INDEX_VERSION: index_version,
                        ATTR_RAG_NAMESPACE: namespace,
                        ATTR_RAG_DOC_IDS: doc_ids,
                        ATTR_RAG_LATENCY_MS: latency_ms,
                    },
                    evidence=evidence,
                    remediation=(
                        f"Re-route retrieval namespace '{namespace}' to active index "
                        f"'{self.config.expected_index_prefix}_prod', rebuild stale embeddings, "
                        f"and enforce a minimum similarity circuit breaker (>= {self.config.max_similarity_threshold:.2f}) "
                        f"before calling the LLM."
                    ),
                )
        return None

    def _detect_tool_loop(self, tree: TraceTree) -> AnomalyFinding | None:
        tool_spans = [sp for sp in tree.spans if sp.name == "tool.execute"]
        if len(tool_spans) < self.config.tool_repeat_threshold:
            return None

        hash_counts: Counter[str] = Counter()
        spans_by_hash: dict[str, list[SpanRecord]] = {}
        for sp in tool_spans:
            args_hash = str(sp.attributes.get(ATTR_TOOL_ARGS_HASH, ""))
            if not args_hash:
                continue
            hash_counts[args_hash] += 1
            spans_by_hash.setdefault(args_hash, []).append(sp)

        if not hash_counts:
            return None

        top_hash, repeat_count = hash_counts.most_common(1)[0]
        if repeat_count < self.config.tool_repeat_threshold:
            return None

        loop_spans = sorted(
            spans_by_hash[top_hash], key=lambda s: (s.start_time_ns, s.span_id)
        )
        culprit = loop_spans[0]
        tool_name = str(culprit.attributes.get(ATTR_TOOL_NAME, "unknown"))
        statuses = [str(sp.attributes.get(ATTR_TOOL_STATUS, "unknown")) for sp in loop_spans]
        max_attempt = max(
            int(sp.attributes.get(ATTR_TOOL_RETRY_ATTEMPT, idx + 1))
            for idx, sp in enumerate(loop_spans)
        )
        total_tool_ms = round(
            sum(float(sp.attributes.get(ATTR_TOOL_LATENCY_MS, sp.duration_ms)) for sp in loop_spans),
            3,
        )
        error_codes = sorted(
            {
                str(sp.attributes.get(ATTR_TOOL_ERROR_CODE))
                for sp in loop_spans
                if sp.attributes.get(ATTR_TOOL_ERROR_CODE)
            }
        )

        evidence = [
            f"tool.execute repeated identical tool.args_hash='{top_hash}' "
            f"{repeat_count}x (threshold >= {self.config.tool_repeat_threshold}) "
            f"for tool '{tool_name}'.",
            f"Retry attempts escalated to {max_attempt}, burning {total_tool_ms:.2f} ms "
            f"across {len(loop_spans)} tool.execute spans (statuses={statuses}).",
        ]
        if error_codes:
            evidence.append(f"Ambiguous tool error codes observed: {error_codes}.")

        return AnomalyFinding(
            classification=FailureClass.AGENT_TOOL_LOOP,
            severity="HIGH",
            confidence=0.99,
            culprit_span_id=culprit.span_id,
            culprit_span_name=culprit.name,
            affected_span_ids=[sp.span_id for sp in loop_spans],
            waterfall_path=tree.path_for(culprit.span_id),
            anomalous_attributes={
                ATTR_TOOL_NAME: tool_name,
                ATTR_TOOL_ARGS_HASH: top_hash,
                "tool.repeat_count": repeat_count,
                "tool.max_retry_attempt": max_attempt,
                "tool.statuses": statuses,
                "tool.total_latency_ms": total_tool_ms,
                "tool.error_codes": error_codes,
            },
            evidence=evidence,
            remediation=(
                f"Add idempotency/loop guard on tool '{tool_name}' keying on tool.args_hash "
                f"(cap identical calls at 2), convert ambiguous retry payloads ({error_codes or 'non-ok'}) "
                f"into structured terminal errors, and apply exponential backoff."
            ),
        )

    def _detect_prompt_bloat(self, tree: TraceTree) -> AnomalyFinding | None:
        llm_spans = [sp for sp in tree.spans if sp.name == "llm.call"]
        if not llm_spans:
            return None

        root = tree.root_span()
        root_prompt_ver = (
            str(root.attributes.get(ATTR_PROMPT_TEMPLATE_VERSION, "unknown"))
            if root
            else "unknown"
        )
        baseline_tokens = max(1.0, self.config.baseline_input_tokens)
        token_cutoff = baseline_tokens * self.config.input_token_spike_multiplier

        for sp in llm_spans:
            attrs = sp.attributes
            input_tokens = int(attrs.get(ATTR_GEN_AI_INPUT_TOKENS, 0))
            output_tokens = int(attrs.get(ATTR_GEN_AI_OUTPUT_TOKENS, 0))
            cost_usd = float(attrs.get(ATTR_GEN_AI_COST_USD, 0.0))
            prompt_ver = str(attrs.get(ATTR_LLM_PROMPT_VERSION, root_prompt_ver))
            model = str(attrs.get(ATTR_GEN_AI_REQUEST_MODEL, "unknown"))
            ttft_ms = float(attrs.get(ATTR_LLM_TTFT_MS, 0.0))

            ratio = round(input_tokens / baseline_tokens, 2)
            if input_tokens >= token_cutoff:
                cost_ratio = (
                    round(cost_usd / self.config.baseline_cost_usd, 2)
                    if self.config.baseline_cost_usd and self.config.baseline_cost_usd > 0
                    else None
                )
                evidence = [
                    f"gen_ai.usage.input_tokens={input_tokens} is {ratio:.2f}x the calibrated "
                    f"baseline ({baseline_tokens:.1f} tokens; threshold >= "
                    f"{self.config.input_token_spike_multiplier:.1f}x).",
                    f"Prompt template version '{prompt_ver}' on model '{model}' incurred "
                    f"gen_ai.usage.cost_usd=${cost_usd:.6f}"
                    + (f" ({cost_ratio:.2f}x baseline cost)." if cost_ratio else "."),
                ]

                anomalous: dict[str, Any] = {
                    ATTR_GEN_AI_INPUT_TOKENS: input_tokens,
                    ATTR_GEN_AI_OUTPUT_TOKENS: output_tokens,
                    ATTR_GEN_AI_COST_USD: cost_usd,
                    ATTR_LLM_PROMPT_VERSION: prompt_ver,
                    ATTR_GEN_AI_REQUEST_MODEL: model,
                    ATTR_LLM_TTFT_MS: ttft_ms,
                    "baseline.input_tokens": baseline_tokens,
                    "anomaly.input_token_multiplier": ratio,
                }
                if cost_ratio is not None:
                    anomalous["anomaly.cost_multiplier"] = cost_ratio

                return AnomalyFinding(
                    classification=FailureClass.PROMPT_REGRESSION_TOKEN_BLOAT,
                    severity="HIGH",
                    confidence=0.99,
                    culprit_span_id=sp.span_id,
                    culprit_span_name=sp.name,
                    affected_span_ids=[sp.span_id],
                    waterfall_path=tree.path_for(sp.span_id),
                    anomalous_attributes=anomalous,
                    evidence=evidence,
                    remediation=(
                        f"Roll back prompt template '{prompt_ver}' to 'v1-concise', diff system "
                        f"prompt token budget in CI, and enforce a hard pre-dispatch prompt token "
                        f"ceiling (<= {int(token_cutoff)} tokens) before calling '{model}'."
                    ),
                )
        return None
