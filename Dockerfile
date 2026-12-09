FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim

WORKDIR /app

COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev

COPY src ./src
COPY ui ./ui
COPY doc ./doc
COPY bench/results ./bench/results

ENV TRACE_FILE=/app/bench/results/live_otel_traces.jsonl
ENV BENCH_RESULTS_FILE=/app/bench/results/results.json

EXPOSE 8000

CMD ["uv", "run", "--no-dev", "uvicorn", "llm_obs.server:app", "--host", "0.0.0.0", "--port", "8000"]
