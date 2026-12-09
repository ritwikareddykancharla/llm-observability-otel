"""Prompt template registry supporting healthy concise prompts and Failure C token bloat."""

from __future__ import annotations

import json
from typing import Any

from llm_obs.retriever import RetrievedChunk

PROMPT_V1_CONCISE = "v1-concise"
PROMPT_V2_BLOATED = "v2-bloated"

_CONCISE_SYSTEM_PROMPT = (
    "You are an SRE incident response assistant. Answer in 3-4 concise bullet points grounded "
    "in the retrieved runbooks and live service telemetry. Cite specific commands or thresholds "
    "when available, and keep responses under 110 words."
)

# Realistic prompt regression (`v2-bloated`): an unpruned template update embeds legacy
# enterprise governance appendices, duplicated verbose JSON schema specs, and redundant
# few-shot incident transcripts, inflating input tokens >= 4x while still returning HTTP 200.
_BLOATED_GOVERNANCE_APPENDIX = "\n".join(
    [
        "=== LEGACY ENTERPRISE INCIDENT GOVERNANCE COMPENDIUM (UNPRUNED TEMPLATE v2) ===",
        *(
            f"Policy Clause {idx:02d} [Region-{region}]: All automated SRE advisory agents must "
            f"preserve audit trail metadata, cross-check change-advisory-board freeze windows, "
            f"validate secondary telemetry channels, confirm pager escalation ownership, verify "
            f"blast-radius containment boundaries across tier-0, tier-1, and tier-2 services, "
            f"record rollback checkpoints prior to mutating state, and avoid issuing destructive "
            f"commands without operator confirmation in production cluster {cluster}."
            for idx, (region, cluster) in enumerate(
                [
                    ("us-east-1", "prod-use1-core-a"),
                    ("us-east-2", "prod-use2-core-b"),
                    ("us-west-2", "prod-usw2-edge-a"),
                    ("eu-west-1", "prod-euw1-core-a"),
                    ("eu-central-1", "prod-euc1-data-b"),
                    ("ap-northeast-1", "prod-apne1-edge-a"),
                    ("ap-southeast-1", "prod-apse1-core-a"),
                    ("sa-east-1", "prod-sae1-edge-b"),
                    ("ca-central-1", "prod-cac1-core-a"),
                    ("me-south-1", "prod-mes1-edge-a"),
                    ("us-east-1", "prod-use1-payments-a"),
                    ("us-west-2", "prod-usw2-payments-b"),
                    ("eu-west-1", "prod-euw1-payments-a"),
                    ("eu-central-1", "prod-euc1-search-a"),
                    ("ap-northeast-1", "prod-apne1-search-b"),
                    ("ap-southeast-1", "prod-apse1-stream-a"),
                    ("us-east-1", "prod-use1-stream-b"),
                    ("us-west-2", "prod-usw2-cache-a"),
                ],
                start=1,
            )
        ),
        "=== DUPLICATED LEGACY FEW-SHOT TRANSCRIPT ARCHIVE ===",
        *(
            f"Example Incident #{i}: Operator asked about cluster latency spike on shard-{i}. "
            f"Assistant reviewed synthetic checks, ingress TLS handshake duration, connection pool "
            f"wait queues, WAL write amplification, kernel TCP retransmit counters, and container "
            f"CPU throttling before summarizing step-by-step mitigation and post-incident follow-up."
            for i in range(1, 16)
        ),
    ]
)


def build_messages(
    query: str,
    chunks: list[RetrievedChunk],
    tool_payload: dict[str, Any],
    prompt_version: str = PROMPT_V1_CONCISE,
) -> list[dict[str, str]]:
    """Construct OpenAI-compatible chat messages for the specified prompt template version."""
    if prompt_version == PROMPT_V2_BLOATED:
        system_content = f"{_CONCISE_SYSTEM_PROMPT}\n\n{_BLOATED_GOVERNANCE_APPENDIX}"
    else:
        system_content = _CONCISE_SYSTEM_PROMPT

    if chunks:
        context_block = "\n".join(
            f"- [{c.doc_id}] {c.title}: {c.content}" for c in chunks
        )
    else:
        context_block = "- (No relevant runbooks matched above similarity threshold.)"

    tool_block = json.dumps(tool_payload, sort_keys=True)

    user_content = (
        f"Incident Question: {query}\n\n"
        f"Retrieved Runbooks:\n{context_block}\n\n"
        f"Tool Telemetry:\n{tool_block}"
    )

    if prompt_version == PROMPT_V2_BLOATED:
        # Realistic double-injection bug: the regressed template also duplicates context twice.
        user_content = (
            f"{user_content}\n\n"
            f"--- Redundant Context Snapshot (Template v2 Bug) ---\n{context_block}\n"
            f"--- Redundant Telemetry Snapshot ---\n{tool_block}"
        )

    return [
        {"role": "system", "content": system_content},
        {"role": "user", "content": user_content},
    ]
