"""Naive baseline monitor (HTTP status + response length + error-string check).

Represents standard production API monitoring without OpenTelemetry GenAI spans.
Because all three planted failures (`BAD_RETRIEVAL_STALE_INDEX`, `AGENT_TOOL_LOOP`,
`PROMPT_REGRESSION_TOKEN_BLOAT`) return HTTP 200 OK with fluent LLM prose, this monitor
is structurally blind to silent-200 LLM failures.
"""

from __future__ import annotations

import re

from pydantic import BaseModel

ERROR_PATTERNS = re.compile(
    r"(internal server error|traceback \(most recent call last\)|http 50[0-4]|"
    r"service unavailable|fatal error|failed to generate response)",
    re.IGNORECASE,
)


class BaselineVerdict(BaseModel):
    trace_id: str
    http_status_code: int
    response_length_chars: int
    is_failure: bool
    predicted_class: str  # "HEALTHY" or "HTTP_OR_RESPONSE_ERROR" (cannot attribute RCA)
    reason: str


class BaselineHTTPMonitor:
    """Checks only HTTP status code, minimum response length, and fatal error strings."""

    def __init__(self, min_response_chars: int = 20) -> None:
        self.min_response_chars = min_response_chars

    def evaluate(
        self,
        trace_id: str,
        http_status_code: int,
        response_text: str,
    ) -> BaselineVerdict:
        cleaned = response_text.strip()
        length = len(cleaned)

        if http_status_code >= 400 or http_status_code == 0:
            return BaselineVerdict(
                trace_id=trace_id,
                http_status_code=http_status_code,
                response_length_chars=length,
                is_failure=True,
                predicted_class="HTTP_OR_RESPONSE_ERROR",
                reason=f"Non-2xx HTTP status code ({http_status_code}).",
            )

        if length < self.min_response_chars:
            return BaselineVerdict(
                trace_id=trace_id,
                http_status_code=http_status_code,
                response_length_chars=length,
                is_failure=True,
                predicted_class="HTTP_OR_RESPONSE_ERROR",
                reason=f"Response too short ({length} < {self.min_response_chars} chars).",
            )

        match = ERROR_PATTERNS.search(cleaned)
        if match:
            return BaselineVerdict(
                trace_id=trace_id,
                http_status_code=http_status_code,
                response_length_chars=length,
                is_failure=True,
                predicted_class="HTTP_OR_RESPONSE_ERROR",
                reason=f"Matched fatal error keyword: '{match.group(0)}'.",
            )

        return BaselineVerdict(
            trace_id=trace_id,
            http_status_code=http_status_code,
            response_length_chars=length,
            is_failure=False,
            predicted_class="HEALTHY",
            reason=f"HTTP {http_status_code} with {length}-char non-error response.",
        )
