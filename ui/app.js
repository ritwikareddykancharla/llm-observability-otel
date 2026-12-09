const state = {
  traces: [],
  benchmark: null,
  filter: "ALL",
  selectedTraceId: null,
  selectedDetail: null,
  selectedSpanId: null,
};

function esc(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function shortClass(cls) {
  const map = {
    HEALTHY: "HEALTHY",
    BAD_RETRIEVAL_STALE_INDEX: "BAD_RETRIEVAL",
    AGENT_TOOL_LOOP: "TOOL_LOOP",
    PROMPT_REGRESSION_TOKEN_BLOAT: "TOKEN_BLOAT",
  };
  return map[cls] || cls;
}

function spanBarClass(name, isCulprit) {
  if (isCulprit) return "bar-culprit";
  if (name === "agent.run") return "bar-agent";
  if (name === "rag.retrieve") return "bar-rag";
  if (name === "tool.execute") return "bar-tool";
  if (name === "llm.call") return "bar-llm";
  return "bar-agent";
}

async function init() {
  bindTabs();
  bindFilters();
  await Promise.all([loadBenchmark(), loadTraces()]);
}

function bindTabs() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
    });
  });
}

function bindFilters() {
  document.querySelectorAll("#filter-pills .pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll("#filter-pills .pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      state.filter = pill.dataset.filter;
      renderTraceList();
    });
  });
}

async function loadBenchmark() {
  try {
    const res = await fetch("/v1/benchmark");
    if (!res.ok) return;
    state.benchmark = await res.json();
    renderKPIs();
    renderBenchmarkTables();
  } catch (err) {
    console.warn("Benchmark unavailable:", err);
  }
}

async function loadTraces() {
  const res = await fetch("/v1/traces?limit=200");
  const data = await res.json();
  state.traces = data.traces || [];
  document.getElementById("calibration-note").textContent =
    `Calibrated baseline input tokens: ${data.baseline_input_tokens_calibrated} (3x spike threshold)`;
  renderTraceList();
  const firstFailure = state.traces.find((t) => t.is_failure) || state.traces[0];
  if (firstFailure) {
    await selectTrace(firstFailure.trace_id);
  }
}

function renderKPIs() {
  const b = state.benchmark;
  if (!b) return;
  const s = b.summary;
  const o = b.otel_metrics;
  const base = b.baseline_metrics;
  const oh = b.instrumentation_overhead;

  document.getElementById("kpi-total").textContent = `${s.total_traces}`;
  document.getElementById("kpi-total-sub").textContent =
    `${s.healthy_count} healthy · ${s.failure_count} planted silent-200`;

  document.getElementById("kpi-silent").textContent =
    `${o.silent_200_caught}/${s.failure_count} (${(o.silent_200_catch_rate * 100).toFixed(0)}%)`;
  document.getElementById("kpi-silent-sub").textContent =
    `Baseline caught ${base.silent_200_caught}/${s.failure_count} (${(base.silent_200_catch_rate * 100).toFixed(0)}%)`;

  document.getElementById("kpi-f1").textContent = o.f1.toFixed(3);
  document.getElementById("kpi-f1-sub").textContent =
    `P=${o.precision.toFixed(2)} R=${o.recall.toFixed(2)} (Baseline F1=${base.f1.toFixed(3)})`;

  document.getElementById("kpi-rca").textContent =
    `${(o.root_cause_accuracy * 100).toFixed(1)}%`;
  document.getElementById("kpi-rca-sub").textContent =
    `Culprit span_id accuracy ${(o.culprit_span_accuracy * 100).toFixed(1)}%`;

  document.getElementById("kpi-overhead").textContent = `${oh.overhead_per_span_ms.toFixed(3)} ms`;
  document.getElementById("kpi-overhead-sub").textContent =
    `${oh.overhead_per_trace_ms.toFixed(3)} ms/trace (${oh.spans_per_trace} spans)`;
}

function renderBenchmarkTables() {
  const b = state.benchmark;
  if (!b) return;
  const o = b.otel_metrics;
  const base = b.baseline_metrics;
  const oh = b.instrumentation_overhead;

  document.getElementById("bench-meta").textContent =
    `Recorded ${b.metadata.recorded_at_utc} · Models: ${b.metadata.models.join(", ")} · ` +
    `${b.summary.total_traces} live HF Router runs · Calibrated baseline: ${b.calibration.baseline_input_tokens} input tokens.`;

  const compRows = [
    ["Failure Detection Precision", base.precision.toFixed(3), o.precision.toFixed(3), `+${(o.precision - base.precision).toFixed(3)}`],
    ["Failure Detection Recall", base.recall.toFixed(3), o.recall.toFixed(3), `+${(o.recall - base.recall).toFixed(3)}`],
    ["Failure Detection F1", base.f1.toFixed(3), o.f1.toFixed(3), `+${(o.f1 - base.f1).toFixed(3)}`],
    [
      "Silent-200 Failure Catch Rate",
      `${base.silent_200_caught}/${b.summary.failure_count} (${(base.silent_200_catch_rate * 100).toFixed(1)}%)`,
      `${o.silent_200_caught}/${b.summary.failure_count} (${(o.silent_200_catch_rate * 100).toFixed(1)}%)`,
      `+${((o.silent_200_catch_rate - base.silent_200_catch_rate) * 100).toFixed(1)} pp`,
    ],
    [
      "4-Class Root-Cause Attribution",
      `${(base.root_cause_accuracy * 100).toFixed(1)}%`,
      `${(o.root_cause_accuracy * 100).toFixed(1)}%`,
      `+${((o.root_cause_accuracy - base.root_cause_accuracy) * 100).toFixed(1)} pp`,
    ],
    [
      "Culprit Span Pinpointing Accuracy",
      "0.0% (no spans)",
      `${(o.culprit_span_accuracy * 100).toFixed(1)}%`,
      `+${(o.culprit_span_accuracy * 100).toFixed(1)} pp`,
    ],
    [
      "Span-Level OTel Overhead",
      "0.000 ms",
      `${oh.overhead_per_span_ms.toFixed(4)} ms/span`,
      `${oh.overhead_per_trace_ms.toFixed(4)} ms/trace`,
    ],
  ];

  document.querySelector("#comparison-table tbody").innerHTML = compRows
    .map(
      (r) =>
        `<tr><td><strong>${esc(r[0])}</strong></td><td class="mono">${esc(r[1])}</td><td class="mono">${esc(r[2])}</td><td class="mono">${esc(r[3])}</td></tr>`
    )
    .join("");

  const breakdownRows = Object.entries(b.per_class_breakdown || {}).map(([cls, row]) => {
    return `<tr>
      <td><span class="badge ${cls === "HEALTHY" ? "badge-ok" : "badge-fail"}">${esc(cls)}</span></td>
      <td class="mono">${row.count}</td>
      <td class="mono">${row.http_200_count}/${row.count}</td>
      <td class="mono">${row.baseline_flagged}/${row.count}</td>
      <td class="mono">${row.otel_detected_exact}/${row.count}</td>
      <td class="mono">${row.mean_input_tokens.toFixed(1)}</td>
      <td class="mono">${row.mean_max_similarity.toFixed(4)}</td>
      <td class="mono">${row.mean_tool_spans.toFixed(1)}</td>
      <td class="mono">$${row.mean_cost_usd.toFixed(6)}</td>
    </tr>`;
  });
  document.querySelector("#breakdown-table tbody").innerHTML = breakdownRows.join("");
}

function renderTraceList() {
  const listEl = document.getElementById("trace-list");
  const visible = state.traces.filter((t) =>
    state.filter === "ALL" ? true : t.classification === state.filter
  );
  document.getElementById("trace-count-badge").textContent = `${visible.length}`;

  listEl.innerHTML = visible
    .map((t) => {
      const selected = t.trace_id === state.selectedTraceId ? "selected" : "";
      const verdictClass = t.is_failure ? "badge-fail" : "badge-ok";
      return `<div class="trace-row ${selected}" data-id="${esc(t.trace_id)}">
        <div class="trace-row-top">
          <span class="mono">${esc(t.trace_id.slice(0, 12))}…</span>
          <div>
            <span class="badge badge-http">HTTP ${t.http_status_code}</span>
            <span class="badge ${verdictClass}">${esc(shortClass(t.classification))}</span>
          </div>
        </div>
        <div class="trace-query" title="${esc(t.query)}">${esc(t.query || "(no query)")}</div>
        <div class="trace-meta">
          <span>${t.span_count} spans</span>
          <span>${t.total_duration_ms.toFixed(0)} ms</span>
          <span>${t.input_tokens} in-tok</span>
          <span>$${t.total_cost_usd.toFixed(6)}</span>
        </div>
      </div>`;
    })
    .join("");

  listEl.querySelectorAll(".trace-row").forEach((el) => {
    el.addEventListener("click", () => selectTrace(el.dataset.id));
  });
}

async function selectTrace(traceId) {
  state.selectedTraceId = traceId;
  renderTraceList();
  const res = await fetch(`/v1/traces/${encodeURIComponent(traceId)}`);
  if (!res.ok) return;
  const detail = await res.json();
  state.selectedDetail = detail;
  state.selectedSpanId =
    detail.diagnosis.culprit_span_id || detail.trace.root_span_id || detail.trace.spans[0]?.span_id;
  renderDetail();
}

function renderDetail() {
  const container = document.getElementById("detail-panel");
  const detail = state.selectedDetail;
  if (!detail) return;

  const diag = detail.diagnosis;
  const trace = detail.trace;
  const affected = new Set(diag.affected_span_ids || []);
  const totalMs = Math.max(trace.total_duration_ms, 0.001);

  const selectedWf =
    trace.waterfall.find((w) => w.span.span_id === state.selectedSpanId) || trace.waterfall[0];
  const selectedSpan = selectedWf ? selectedWf.span : null;
  const anomalousKeys = new Set(Object.keys(diag.anomalous_attributes || {}));

  const wfRowsHtml = trace.waterfall
    .map((item) => {
      const sp = item.span;
      const isCulprit = sp.span_id === diag.culprit_span_id || affected.has(sp.span_id);
      const isSelected = sp.span_id === state.selectedSpanId;
      const leftPct = Math.min(98, (item.offset_ms / totalMs) * 100);
      const widthPct = Math.max(1.2, Math.min(100 - leftPct, (sp.duration_ms / totalMs) * 100));
      const indent = item.depth * 16;
      const culpritPill =
        sp.span_id === diag.culprit_span_id
          ? '<span class="badge badge-fail">CULPRIT</span>'
          : isCulprit
            ? '<span class="badge badge-fail">LOOP</span>'
            : "";

      return `<div class="wf-row ${isCulprit ? "culprit-span" : ""} ${isSelected ? "selected-span" : ""}" data-span-id="${esc(sp.span_id)}">
        <div class="wf-name" style="padding-left:${indent}px">
          <span>${esc(sp.name)}</span>
          ${culpritPill}
        </div>
        <div class="wf-track">
          <div class="wf-bar ${spanBarClass(sp.name, isCulprit)}" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%;"></div>
        </div>
        <div class="wf-dur">${sp.duration_ms.toFixed(1)} ms</div>
      </div>`;
    })
    .join("");

  const attrRowsHtml = selectedSpan
    ? Object.entries(selectedSpan.attributes || {})
        .map(([k, v]) => {
          const isBad =
            anomalousKeys.has(k) &&
            (selectedSpan.span_id === diag.culprit_span_id || affected.has(selectedSpan.span_id));
          const valStr = typeof v === "object" ? JSON.stringify(v) : String(v);
          return `<div class="${isBad ? "attr-anomalous" : ""}" style="display:contents">
            <div class="attr-key">${esc(k)}</div>
            <div class="attr-val">${esc(valStr)}</div>
          </div>`;
        })
        .join("")
    : "";

  const baselineNote = detail.benchmark_record
    ? `Baseline HTTP Monitor: <strong>${detail.benchmark_record.baseline_is_failure ? "FLAGGED" : "MISSED (HTTP 200 OK)"}</strong>`
    : `HTTP Status: <strong>${diag.http_status_code} OK</strong>`;

  container.innerHTML = `
    <div class="rca-banner ${diag.is_failure ? "failure" : "healthy"}">
      <h3>
        <span class="badge ${diag.is_failure ? "badge-fail" : "badge-ok"}">${esc(diag.classification)}</span>
        <span class="badge badge-http">HTTP ${diag.http_status_code}</span>
        <span class="mono">trace_id=${esc(trace.trace_id)}</span>
      </h3>
      <div class="trace-meta" style="margin-bottom:8px;">
        <span>${baselineNote}</span>
        <span>·</span>
        <span>Culprit Span: <code class="mono">${esc(diag.culprit_span_id || "none")}</code></span>
        <span>·</span>
        <span>Path: <code class="mono">${esc(diag.waterfall_path || "agent.run")}</code></span>
      </div>
      <ul class="rca-evidence">
        ${(diag.evidence || []).map((e) => `<li>${esc(e)}</li>`).join("")}
      </ul>
      <div class="remediation-box"><strong>Remediation:</strong> ${esc(diag.remediation)}</div>
    </div>

    <div class="waterfall-box">
      <div class="wf-head">
        <div>Span Waterfall (${trace.spans.length} spans)</div>
        <div>Timeline (0 ms → ${trace.total_duration_ms.toFixed(1)} ms)</div>
        <div style="text-align:right">Duration</div>
      </div>
      ${wfRowsHtml}
    </div>

    ${
      selectedSpan
        ? `<div class="span-inspector">
            <h3 style="margin:0 0 8px;font-size:14px;">
              Span Attributes · <span class="mono">${esc(selectedSpan.name)}</span>
              <span class="muted" style="margin-left:8px;">span_id=${esc(selectedSpan.span_id)} · parent=${esc(selectedSpan.parent_span_id || "root")}</span>
            </h3>
            <div class="attr-grid">${attrRowsHtml}</div>
          </div>`
        : ""
    }
  `;

  container.querySelectorAll(".wf-row").forEach((row) => {
    row.addEventListener("click", () => {
      state.selectedSpanId = row.dataset.spanId;
      renderDetail();
    });
  });
}

init();
