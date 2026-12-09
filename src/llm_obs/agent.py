"""Instrumented RAG + Tool-Using SRE Agent emitting hierarchical OpenTelemetry traces.

Span hierarchy for every run:
    agent.run (root span)
      ├── rag.retrieve
      ├── tool.execute (1x healthy, or >=3x repeating args_hash under AGENT_TOOL_LOOP)
      └── llm.call
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Any

from opentelemetry.trace import SpanKind, Status, StatusCode, Tracer

from llm_obs.llm_client import DEFAULT_MODEL, LLMCallResult, LLMClientProtocol
from llm_obs.prompts import PROMPT_V1_CONCISE, PROMPT_V2_BLOATED, build_messages
from llm_obs.retriever import RetrievalResult, RunbookRetriever
from llm_obs.telemetry import (
    ATTR_AGENT_NAME,
    ATTR_AGENT_STEPS,
    ATTR_HTTP_STATUS,
    ATTR_PROMPT_TEMPLATE_VERSION,
    ATTR_SESSION_ID,
    ATTR_TOTAL_COST_USD,
    ATTR_TOTAL_INPUT_TOKENS,
    ATTR_TOTAL_OUTPUT_TOKENS,
    ATTR_USER_ID,
    format_span_id,
    format_trace_id,
)
from llm_obs.tools import SREToolExecutor, ToolExecutionResult


class FaultMode(StrEnum):
    """Supported production failure injection modes (all return HTTP 200 externally)."""

    NONE = "HEALTHY"
    BAD_RETRIEVAL_STALE_INDEX = "BAD_RETRIEVAL_STALE_INDEX"
    AGENT_TOOL_LOOP = "AGENT_TOOL_LOOP"
    PROMPT_REGRESSION_TOKEN_BLOAT = "PROMPT_REGRESSION_TOKEN_BLOAT"


@dataclass(frozen=True)
class AgentRunRequest:
    query: str
    service: str
    tool_name: str = "check_service_health"
    user_id: str = "sre-oncall-01"
    session_id: str = "sess-default"
    model: str = DEFAULT_MODEL
    top_k: int = 3
    fault_mode: FaultMode = FaultMode.NONE


@dataclass(frozen=True)
class AgentRunResponse:
    trace_id: str
    root_span_id: str
    http_status_code: int
    answer: str
    fault_mode: FaultMode
    model: str
    prompt_version: str
    retrieval: RetrievalResult
    tool_calls: list[ToolExecutionResult]
    llm: LLMCallResult
    total_cost_usd: float


class ObservedRAGAgent:
    """Production-style RAG + tool-using agent fully instrumented with OpenTelemetry."""

    def __init__(
        self,
        llm_client: LLMClientProtocol,
        retriever: RunbookRetriever | None = None,
        tool_executor: SREToolExecutor | None = None,
        max_tool_retries: int = 4,
    ) -> None:
        self.llm_client = llm_client
        self.retriever = retriever or RunbookRetriever()
        self.tool_executor = tool_executor or SREToolExecutor()
        self.max_tool_retries = max_tool_retries

    def run(self, req: AgentRunRequest, tracer: Tracer) -> AgentRunResponse:
        use_stale_index = req.fault_mode == FaultMode.BAD_RETRIEVAL_STALE_INDEX
        inject_tool_loop = req.fault_mode == FaultMode.AGENT_TOOL_LOOP
        prompt_version = (
            PROMPT_V2_BLOATED
            if req.fault_mode == FaultMode.PROMPT_REGRESSION_TOKEN_BLOAT
            else PROMPT_V1_CONCISE
        )

        with tracer.start_as_current_span("agent.run", kind=SpanKind.SERVER) as root_span:
            ctx = root_span.get_span_context()
            trace_id = format_trace_id(ctx.trace_id)
            root_span_id = format_span_id(ctx.span_id)

            root_span.set_attribute(ATTR_AGENT_NAME, "sre-runbook-agent")
            root_span.set_attribute(ATTR_USER_ID, req.user_id)
            root_span.set_attribute(ATTR_SESSION_ID, req.session_id)
            root_span.set_attribute(ATTR_PROMPT_TEMPLATE_VERSION, prompt_version)

            # Stage 1: RAG retrieval
            retrieval = self.retriever.retrieve(
                req.query,
                tracer,
                top_k=req.top_k,
                use_stale_index=use_stale_index,
            )

            # Stage 2: Operational tool execution (with retry loop on ambiguous payloads)
            tool_args: dict[str, Any] = {"service": req.service, "window_minutes": 15}
            tool_calls: list[ToolExecutionResult] = []
            for attempt in range(1, self.max_tool_retries + 1):
                res = self.tool_executor.execute(
                    req.tool_name,
                    tool_args,
                    tracer,
                    retry_attempt=attempt,
                    inject_ambiguous_failure=inject_tool_loop,
                )
                tool_calls.append(res)
                if res.status == "ok":
                    break

            final_tool_payload = tool_calls[-1].payload
            if tool_calls[-1].status != "ok":
                # Graceful degradation: agent falls back to partial context and still
                # answers the user with HTTP 200 OK (creating a silent-200 failure).
                final_tool_payload = {
                    "service": req.service,
                    "telemetry_note": "live probe timed out after retries; using cached defaults",
                }

            # Stage 3: LLM synthesis call
            messages = build_messages(
                query=req.query,
                chunks=retrieval.chunks,
                tool_payload=final_tool_payload,
                prompt_version=prompt_version,
            )
            llm_result = self.llm_client.complete(
                messages=messages,
                model=req.model,
                prompt_version=prompt_version,
                tracer=tracer,
            )

            total_steps = 1 + len(tool_calls) + 1  # rag + tool attempts + llm
            total_cost_usd = llm_result.cost_usd

            root_span.set_attribute(ATTR_AGENT_STEPS, total_steps)
            root_span.set_attribute(ATTR_TOTAL_INPUT_TOKENS, llm_result.input_tokens)
            root_span.set_attribute(ATTR_TOTAL_OUTPUT_TOKENS, llm_result.output_tokens)
            root_span.set_attribute(ATTR_TOTAL_COST_USD, total_cost_usd)
            root_span.set_attribute(ATTR_HTTP_STATUS, 200)
            root_span.set_status(Status(StatusCode.OK))

            return AgentRunResponse(
                trace_id=trace_id,
                root_span_id=root_span_id,
                http_status_code=200,
                answer=llm_result.content,
                fault_mode=req.fault_mode,
                model=llm_result.response_model,
                prompt_version=prompt_version,
                retrieval=retrieval,
                tool_calls=tool_calls,
                llm=llm_result,
                total_cost_usd=total_cost_usd,
            )
