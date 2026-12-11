"use strict";

const REDUCED_MOTION =
  typeof window !== "undefined" &&
  window.matchMedia &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const state = {
  benchmark: null,
  traces: [],
  detailsById: {},
  baselineTokens: 281.5,
  filter: "ALL",
  tableFilter: "ALL",
  tableSearch: "",
  selectedTraceId: null,
  selectedSpanId: null,
  waterfallScale: "log", // "log" | "linear"
  archZoom: 1.0,
  flowScenario: "BAD_RETRIEVAL_STALE_INDEX",
  flowPlaying: false,
  flowStep: 5, // 0..5 (defaults to Step 6 so full verdict is visible without auto-jumping)
  flowProgress: 5.0,
  lastRenderedStep: -1,
  flowLastTs: 0,
  rafId: null,
};

const FLOW_CASE_IDS = {
  HEALTHY: "healthy-01",
  BAD_RETRIEVAL_STALE_INDEX: "fault-a-retrieval-01",
  AGENT_TOOL_LOOP: "fault-b-tool-loop-01",
  PROMPT_REGRESSION_TOKEN_BLOAT: "fault-c-prompt-bloat-01",
};

const STEP_CODE_EXCERPTS = {
  HEALTHY: {
    title: "3. Context Nesting, SpanRecord & Tree Rebuild (Verbatim Excerpts)",
    file: "src/llm_obs/agent.py & src/llm_obs/telemetry.py",
    code: `# src/llm_obs/agent.py (lines 97-151, elided)
with tracer.start_as_current_span("agent.run", kind=SpanKind.SERVER) as root_span:
    retrieval = self.retriever.retrieve(req.query, tracer, ...)
    # ...
    res = self.tool_executor.execute(req.tool_name, tool_args, tracer, ...)
    # ...
    llm_result = self.llm_client.complete(messages=messages, ..., tracer=tracer)

# src/llm_obs/telemetry.py (lines 97-108, 198-202)
class SpanRecord(BaseModel):
    # ...
    model_config = ConfigDict(extra="forbid")
    trace_id: str
    span_id: str
    parent_span_id: str | None = None
# ...
for sp in ordered:
    if sp.parent_span_id and sp.parent_span_id in by_id:
        children[sp.parent_span_id].append(sp)
    else:
        roots.append(sp)`,
    note: "All three child spans inherit trace_id and parent_span_id from OTel's ContextVar automatically; no rule fires when similarity >= 0.35, doc_ids is non-empty, max identical args_hash < 3, and input_tokens < 844.5.",
  },
  BAD_RETRIEVAL_STALE_INDEX: {
    title: "3. Rule 1: Retrieval Similarity & Empty Docs (Verbatim Excerpt)",
    file: "src/llm_obs/diagnostics.py (lines 242-278)",
    code: `for sp in rag_spans:
    attrs = sp.attributes
    max_sim = float(attrs.get(ATTR_RAG_MAX_SIMILARITY, 1.0))
    # ...
    doc_ids = attrs.get(ATTR_RAG_DOC_IDS) or []
    index_version = str(attrs.get(ATTR_RAG_INDEX_VERSION, "unknown"))
    # ...
    low_similarity = max_sim < self.config.max_similarity_threshold
    empty_docs = len(doc_ids) == 0
    stale_index = "stale" in index_version.lower() or (
        self.config.expected_index_prefix
        and not index_version.startswith(self.config.expected_index_prefix)
    )
    if low_similarity or empty_docs:
        # ...
        return AnomalyFinding(
            classification=FailureClass.BAD_RETRIEVAL_STALE_INDEX,
            # ...
            culprit_span_id=sp.span_id,
            # ...
            waterfall_path=tree.path_for(sp.span_id),
            # ...
        )`,
    note: "No rule fires on the string 'stale' — stale_index only appends an extra evidence line (and boosts confidence from 0.92 to 0.99 when low_similarity is also true) once low_similarity (< 0.35) or empty_docs (len == 0) triggers the fault on rag.retrieve.",
  },
  AGENT_TOOL_LOOP: {
    title: "3. Rule 2: Canonical SHA-256 args_hash Repeat (Verbatim Excerpt)",
    file: "src/llm_obs/tools.py (39-42) & diagnostics.py (302-321)",
    code: `def compute_args_hash(tool_name: str, args: dict[str, Any]) -> str:
    # ...
    canonical = json.dumps({"tool": tool_name, "args": args}, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]

# src/llm_obs/diagnostics.py (lines 302-321)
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
culprit = loop_spans[0]`,
    note: "Canonical sorted-key JSON hashes both tool_name and args so {a:1,b:2} and {b:2,a:1} collide while bounding attribute size and omitting raw arguments. Empty hashes are skipped, non-consecutive repeats count, max_tool_retries=4 bounds the loop at 4 spans, and loop_spans[0] is selected as culprit_span_id.",
  },
  PROMPT_REGRESSION_TOKEN_BLOAT: {
    title: "3. Rule 3: Median Calibration & 3× Spike (Verbatim Excerpt)",
    file: "src/llm_obs/diagnostics.py (lines 133-137, 386-434)",
    code: `# src/llm_obs/diagnostics.py (lines 133-137)
baseline_tokens = (
    round(statistics.median(input_tokens_samples), 2)
    if input_tokens_samples
    else 400.0
)

# src/llm_obs/diagnostics.py (lines 386-434)
baseline_tokens = max(1.0, self.config.baseline_input_tokens)
token_cutoff = baseline_tokens * self.config.input_token_spike_multiplier
for sp in llm_spans:
    attrs = sp.attributes
    input_tokens = int(attrs.get(ATTR_GEN_AI_INPUT_TOKENS, 0))
    # ...
    if input_tokens >= token_cutoff:
        # ...
        return AnomalyFinding(
            classification=FailureClass.PROMPT_REGRESSION_TOKEN_BLOAT,
            # ...
            culprit_span_id=sp.span_id,
            # ...
            waterfall_path=tree.path_for(sp.span_id),
            # ...
        )`,
    note: "Unsupervised in-sample calibration computes statistics.median across all 30 llm.call spans: the 5 bloated runs sit at ranks 26–30 (2,962–3,073), keeping the median anchored at ranks 15–16 (279 and 284 -> 281.5; cutoff 844.5). Note the rule bug in §05: missing usage defaults input_tokens to 0 and fails open.",
  },
};

function truncateWords(text, maxLen) {
  const s = String(text || "");
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut) + "…";
}

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function shortClass(cls) {
  const map = {
    HEALTHY: "HEALTHY",
    BAD_RETRIEVAL_STALE_INDEX: "STALE_INDEX",
    AGENT_TOOL_LOOP: "TOOL_LOOP",
    PROMPT_REGRESSION_TOKEN_BLOAT: "TOKEN_BLOAT",
  };
  return map[cls] || cls;
}

function showLoadError(msg) {
  const banner = document.getElementById("load-error-banner");
  if (!banner) return;
  banner.textContent = msg;
  banner.classList.add("visible");
}

function spanBarClass(name, isCulprit) {
  if (isCulprit) return "bar-culprit";
  if (name === "agent.run") return "bar-agent";
  if (name === "rag.retrieve") return "bar-rag";
  if (name === "tool.execute") return "bar-tool";
  if (name === "llm.call") return "bar-llm";
  return "bar-agent";
}

function formatUsd(val) {
  const n = Number(val || 0);
  return `$${n.toFixed(6)}`;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function fetchJsonSafe(url) {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

function bindThemeToggle() {
  const btn = document.getElementById("theme-toggle");
  if (!btn) return;
  btn.addEventListener("click", () => {
    const html = document.documentElement;
    const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
    html.setAttribute("data-theme", next);
    btn.textContent = next === "dark" ? "Light Mode" : "Dark Mode";
  });
}

function bindArchTabs() {
  const tabFlow = document.getElementById("view-tab-flow");
  const tabArch = document.getElementById("view-tab-arch");
  const panelFlow = document.getElementById("panel-flow");
  const panelArch = document.getElementById("panel-arch");
  const zoomCtrl = document.getElementById("arch-zoom-controls");

  function setView(mode) {
    const isFlow = mode === "flow";
    tabFlow.classList.toggle("active", isFlow);
    tabFlow.setAttribute("aria-selected", String(isFlow));
    tabArch.classList.toggle("active", !isFlow);
    tabArch.setAttribute("aria-selected", String(!isFlow));
    panelFlow.style.display = isFlow ? "block" : "none";
    panelArch.style.display = isFlow ? "none" : "block";
    zoomCtrl.style.display = isFlow ? "none" : "flex";
  }

  tabFlow.addEventListener("click", () => setView("flow"));
  tabArch.addEventListener("click", () => setView("arch"));

  const applyZoom = (delta, reset = false) => {
    state.archZoom = reset ? 1.0 : Math.min(2.0, Math.max(0.6, +(state.archZoom + delta).toFixed(2)));
    const img = document.getElementById("diagram-img");
    if (img) img.style.transform = `scale(${state.archZoom})`;
    const pct = document.getElementById("zoom-pct");
    if (pct) pct.textContent = `${Math.round(state.archZoom * 100)}%`;
  };

  document.getElementById("btn-zoom-out").addEventListener("click", () => applyZoom(-0.15));
  document.getElementById("zoom-pct").addEventListener("click", () => applyZoom(0, true));
  document.getElementById("btn-zoom-in").addEventListener("click", () => applyZoom(0.15));
}

function bindWorkbenchControls() {
  document.querySelectorAll("#filter-pills .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#filter-pills .tab-btn").forEach((b) => {
        b.classList.remove("active", "active-fail");
      });
      const isFail = btn.dataset.filter !== "ALL" && btn.dataset.filter !== "HEALTHY";
      btn.classList.add(isFail ? "active-fail" : "active");
      state.filter = btn.dataset.filter;
      renderTraceList();
    });
  });

  const btnLog = document.getElementById("scale-log");
  const btnLin = document.getElementById("scale-linear");
  btnLog.addEventListener("click", () => {
    state.waterfallScale = "log";
    btnLog.classList.add("active");
    btnLin.classList.remove("active");
    renderDetail();
  });
  btnLin.addEventListener("click", () => {
    state.waterfallScale = "linear";
    btnLin.classList.add("active");
    btnLog.classList.remove("active");
    renderDetail();
  });

  document.querySelectorAll("[data-table-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-table-filter]").forEach((b) => {
        b.classList.remove("active", "active-fail");
      });
      const isFail = btn.dataset.tableFilter !== "ALL" && btn.dataset.tableFilter !== "HEALTHY";
      btn.classList.add(isFail ? "active-fail" : "active");
      state.tableFilter = btn.dataset.tableFilter;
      renderTracesExplorerTable();
    });
  });

  const searchInput = document.getElementById("trace-search");
  if (searchInput) {
    searchInput.addEventListener("input", () => {
      state.tableSearch = searchInput.value.trim().toLowerCase();
      renderTracesExplorerTable();
    });
  }
}

function renderKpis() {
  const b = state.benchmark;
  if (!b) return;
  const s = b.summary;
  const o = b.otel_metrics;
  const base = b.baseline_metrics;
  const oh = b.instrumentation_overhead;

  const failCount = s.failure_count;
  const caught = o.silent_200_caught;
  const exactTotal = Math.round(o.root_cause_accuracy * s.total_traces);
  const perSpanUs = Math.round(oh.overhead_per_span_ms * 1000);
  const perTraceMs = oh.overhead_per_trace_ms.toFixed(1);

  document.getElementById("kpi-silent").textContent = `${base.silent_200_caught}/${failCount} → ${caught}/${failCount}`;
  document.getElementById("kpi-silent-sub").textContent =
    `Status-code check ${base.silent_200_caught}/${failCount} vs. OTel rules ${caught}/${failCount}`;

  document.getElementById("kpi-culprit").textContent = `${exactTotal} / ${s.total_traces}`;
  document.getElementById("kpi-culprit-sub").textContent =
    `${caught}/${failCount} fault span_ids follow from class`;

  document.getElementById("kpi-f1").textContent = `F1 = ${o.f1.toFixed(3)}`;
  document.getElementById("kpi-f1-sub").textContent =
    `Wide planted gaps (7.6× token margin); see §04`;

  document.getElementById("kpi-overhead").textContent = `≈ ${perSpanUs} µs`;
  document.getElementById("kpi-overhead-sub").textContent =
    `≈ ${perTraceMs} ms/trace on request thread; no p99`;

  const pill = document.getElementById("runtime-pill");
  if (pill && b.metadata?.recorded_at_utc) {
    pill.textContent = `Recorded ${b.metadata.recorded_at_utc.slice(0, 10)} · ${s.total_traces} traces · ${s.total_spans_exported} spans`;
  }
}

/* ============================================================================
 * §02 INTERACTIVE TRACE FLOW & SYNCHRONIZED WALKTHROUGH
 * ========================================================================== */

function getFlowTraceRecord(scenario) {
  const wantedCase = FLOW_CASE_IDS[scenario];
  const summary =
    state.traces.find((t) => t.case_id === wantedCase) ||
    state.traces.find((t) => t.classification === scenario) ||
    state.traces[0];
  if (!summary) return null;
  const detail = state.detailsById[summary.trace_id];
  return { summary, detail };
}

function getCulpritNodeIndex(scenario) {
  if (scenario === "BAD_RETRIEVAL_STALE_INDEX") return 1;
  if (scenario === "AGENT_TOOL_LOOP") return 2;
  if (scenario === "PROMPT_REGRESSION_TOKEN_BLOAT") return 3;
  return -1;
}

function spansInEndOrder(spans) {
  return [...spans].sort((a, b) => a.end_time_ns - b.end_time_ns || a.span_id.localeCompare(b.span_id));
}

function populateFlowDiagram(scenario, stepIdx = state.flowStep) {
  const rec = getFlowTraceRecord(scenario);
  if (!rec || !rec.detail) return;

  const { summary, detail } = rec;
  const spans = detail.trace.spans || [];
  const diag = detail.diagnosis;
  const rootSpan = spans.find((s) => s.name === "agent.run") || spans[0];
  const ragSpan = spans.find((s) => s.name === "rag.retrieve");
  const toolSpans = spans.filter((s) => s.name === "tool.execute");
  const toolSpan = toolSpans[0];
  const llmSpan = spans.find((s) => s.name === "llm.call");
  const isFailure = diag.is_failure;
  const culpritIdx = getCulpritNodeIndex(scenario);
  const rulesEvaluated = stepIdx >= 5;
  const cutoffTokens = +(state.baselineTokens * 3.0).toFixed(1);

  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  const setAttr = (id, k, v) => {
    const el = document.getElementById(id);
    if (el) el.setAttribute(k, v);
  };

  setText(
    "svg-trace-header",
    `RECORDED TRACE · ${summary.case_id} · trace_id=${summary.trace_id}`
  );
  setText(
    "svg-model-header",
    `${summary.model.split("/").pop()} (${summary.provider}) · HTTP ${summary.http_status_code}`
  );
  setText(
    "svg-parent-link",
    `contextvars: parent_span_id = ${(rootSpan?.span_id || "").slice(0, 12)}…`
  );
  const respCharsLabel =
    summary.response_length_chars != null ? `${summary.response_length_chars}` : "—";
  setText(
    "svg-http-wire",
    `agent.run → HTTP ${summary.http_status_code} · ${respCharsLabel} chars`
  );

  // Node 0: agent.run
  setText("n0-span", `span=${(rootSpan?.span_id || "").slice(0, 16)}`);
  setText("n0-l1", `dur=${detail.trace.total_duration_ms.toFixed(0)} ms`);
  setText("n0-l2", `http=${summary.http_status_code} · spans=${spans.length}`);
  setText("n0-l3", `prompt=${summary.prompt_version}`);

  // Node 1: rag.retrieve
  const maxSim = ragSpan?.attributes?.["rag.max_similarity"];
  const idxVer = ragSpan?.attributes?.["rag.index_version"] || "unknown";
  const docCount = (ragSpan?.attributes?.["rag.doc_ids"] || []).length;
  setText("n1-span", `span=${(ragSpan?.span_id || "").slice(0, 12)}…`);
  setText("n1-l1", `max_sim=${maxSim !== undefined ? Number(maxSim).toFixed(4) : "—"}`);
  setText("n1-l2", `index=${idxVer}`);
  setText("n1-l3", `doc_ids=${docCount === 0 ? "[]" : `[${docCount} docs]`}`);

  // Node 2: tool.execute
  const tHash = String(toolSpan?.attributes?.["tool.args_hash"] || "").slice(0, 10);
  const tStatus = toolSpan?.attributes?.["tool.status"] || "ok";
  setText("n2-span", `span=${(toolSpan?.span_id || "").slice(0, 12)}…`);
  setText("n2-l1", `tool_spans=${toolSpans.length}×`);
  setText("n2-l2", `status=${tStatus}`);
  setText("n2-l3", `args_hash=${tHash}…`);

  // Dynamic loop arc visibility for Failure B (neutral slate until Step 6)
  const hasLoop = toolSpans.length >= 3;
  const showLoop = hasLoop && stepIdx >= 1;
  const loopOp = showLoop ? "1" : "0";
  const loopHot = rulesEvaluated && hasLoop;
  setAttr("tool-loop-arc", "opacity", loopOp);
  setAttr("tool-loop-arc", "stroke", loopHot ? "#DC2626" : "#475569");
  setAttr("tool-loop-arc", "marker-end", loopHot ? "url(#arrow-red)" : "url(#arrow-ink)");
  setAttr("tool-loop-pill-bg", "opacity", loopOp);
  setAttr("tool-loop-pill-bg", "fill", loopHot ? "#FEE2E2" : "#F1EDE4");
  setAttr("tool-loop-pill-bg", "stroke", loopHot ? "#DC2626" : "#475569");
  setAttr("tool-loop-pill-txt", "opacity", loopOp);
  setAttr("tool-loop-pill-txt", "fill", loopHot ? "#DC2626" : "#475569");
  setText("tool-loop-pill-txt", `LOOP ${toolSpans.length}× SAME HASH`);

  // Node 3: llm.call
  const inTok = llmSpan?.attributes?.["gen_ai.usage.input_tokens"] ?? summary.input_tokens;
  const ttft = llmSpan?.attributes?.["llm.ttft_ms"] ?? summary.ttft_ms;
  const mult = (inTok / Math.max(1, state.baselineTokens)).toFixed(2);
  setText("n3-span", `span=${(llmSpan?.span_id || "").slice(0, 12)}…`);
  setText("n3-l1", `in_tok=${inTok} (${mult}×)`);
  setText("n3-l2", `ttft=${Number(ttft).toFixed(0)} ms`);
  setText("n3-l3", `cost=${formatUsd(summary.total_cost_usd)}`);

  // Node 4: Exporter
  setText("n4-l1", `${spans.length} spans appended in end-order`);

  // Node 5: Offline engine
  setText(
    "n5-l1",
    rulesEvaluated
      ? isFailure
        ? `1 rule fired: ${shortClass(diag.classification)}`
        : "0 rules fired (3/3 checks passed)"
      : "Waiting for Step 6 rule evaluation"
  );
  setText("n5-l3", `3: input_tokens >= ${cutoffTokens} (3.0× median ${state.baselineTokens})`);

  // Reset all 6 node styles to neutral — spans stay neutral until Step 6
  const defaultBars = ["#1E293B", "#0E7490", "#6D28D9", "#059669", "#0F172A", "#0E7490"];
  for (let i = 0; i < 6; i++) {
    setAttr(`box-${i}`, "fill", i === 4 ? "#F1EDE4" : "#FFFFFF");
    setAttr(`box-${i}`, "stroke", "#0F172A");
    setAttr(`box-${i}`, "stroke-width", "2");
    setAttr(`bar-${i}`, "fill", defaultBars[i]);
  }
  if (rulesEvaluated && culpritIdx >= 0) {
    setAttr(`box-${culpritIdx}`, "fill", "#FEE2E2");
    setAttr(`box-${culpritIdx}`, "stroke", "#DC2626");
    setAttr(`box-${culpritIdx}`, "stroke-width", "3.5");
    setAttr(`bar-${culpritIdx}`, "fill", "#DC2626");
  }

  // Bottom Left: Status-Code Check (evaluates at Step 4+)
  if (stepIdx >= 3) {
    setText("http-verdict-title", "No alert fired (HTTP 200 · non-empty body)");
    setText(
      "http-verdict-l1",
      `http_status=${summary.http_status_code} · response_chars=${respCharsLabel} · fatal_strings=0`
    );
    setText(
      "http-verdict-l2",
      isFailure
        ? "Checks status < 400, length >= 20, and error strings; fault passes."
        : "Checks status < 400, length >= 20, and error strings."
    );
  } else {
    setText("http-verdict-title", "Waiting for agent.run HTTP response (Step 4)");
    setText("http-verdict-l1", "Request still in flight inside agent.run");
    setText("http-verdict-l2", "Status-code check runs once agent.run returns HTTP 200.");
  }

  // Bottom Right: OTel Verdict (neutral until Step 6)
  if (!rulesEvaluated) {
    setAttr("otel-card-bg", "fill", "#F1EDE4");
    setAttr("otel-card-bar", "fill", "#475569");
    setAttr("otel-verdict-title", "fill", "#0F172A");
    setAttr("otel-verdict-badge", "fill", "#475569");
    setText("otel-verdict-title", "Pending offline rule evaluation (Step 6)");
    setText(
      "otel-verdict-l1",
      stepIdx < 4
        ? "All spans emit with StatusCode.OK (not flagged at emit time)"
        : "TraceTree.from_spans() rebuilt tree from flat JSONL"
    );
    setText(
      "otel-verdict-l2",
      "Advance to Step 6 to evaluate Rules 1, 2, and 3 on span attributes."
    );
    setText("otel-verdict-badge", "NEUTRAL AT EMIT TIME · EVALUATES AT STEP 6");
  } else if (isFailure) {
    setAttr("otel-card-bg", "fill", "#FEE2E2");
    setAttr("otel-card-bar", "fill", "#DC2626");
    setAttr("otel-verdict-title", "fill", "#991B1B");
    setAttr("otel-verdict-badge", "fill", "#DC2626");
    setText("otel-verdict-title", `1 rule fired: ${diag.classification}`);
    setText(
      "otel-verdict-l1",
      `culprit_span_id=${diag.culprit_span_id} (${diag.waterfall_path})`
    );
    setText("otel-verdict-l2", truncateWords(diag.evidence?.[0] || "", 66));
    setText("otel-verdict-badge", `LOCALIZED FROM JSONL · ${diag.culprit_span_name}`);
  } else {
    setAttr("otel-card-bg", "fill", "#D1FAE5");
    setAttr("otel-card-bar", "fill", "#059669");
    setAttr("otel-verdict-title", "fill", "#065F46");
    setAttr("otel-verdict-badge", "fill", "#059669");
    setText("otel-verdict-title", "0 rules fired (3/3 checks passed)");
    setText(
      "otel-verdict-l1",
      `culprit=null · sim=${Number(maxSim ?? 1.0).toFixed(4)} · tools=${toolSpans.length}× · in_tok=${inTok}`
    );
    setText(
      "otel-verdict-l2",
      `sim >= 0.35, identical hash < 3, input_tokens < ${cutoffTokens}.`
    );
    setText("otel-verdict-badge", "ALL 3 ATTRIBUTE CHECKS PASSED");
  }

  renderWalkthroughPanes(rec, stepIdx);
  updateFlowStageUI(stepIdx, rec);
}

function renderWalkthroughPanes(rec, stepIdx) {
  const { summary, detail } = rec;
  const spans = detail.trace.spans || [];
  const orderedEnd = spansInEndOrder(spans);
  const diag = detail.diagnosis;
  const affected = new Set(diag.affected_span_ids || []);
  const rulesEvaluated = stepIdx >= 5;
  const cutoffTokens = +(state.baselineTokens * 3.0).toFixed(1);

  const heading = document.getElementById("wt-heading");
  const subhead = document.getElementById("wt-subhead");
  if (heading) {
    heading.textContent = `Step-by-Step Walkthrough: ${summary.case_id} (${shortClass(summary.classification)})`;
  }
  if (subhead) {
    subhead.textContent = `trace_id=${summary.trace_id} · ${spans.length} exported spans · Step ${stepIdx + 1} of 6`;
  }

  // Pane 1: Raw exported JSONL in actual end-order
  const jsonlBadge = document.getElementById("wt-jsonl-badge");
  if (jsonlBadge) jsonlBadge.textContent = `${orderedEnd.length} JSONL lines (end-order)`;

  const jsonlWrap = document.getElementById("wt-jsonl-lines");
  if (jsonlWrap) {
    jsonlWrap.innerHTML = orderedEnd
      .map((sp, i) => {
        const isCulprit =
          rulesEvaluated &&
          (sp.span_id === diag.culprit_span_id || affected.has(sp.span_id));
        const isStepActive =
          (stepIdx === 0 && sp.name === "agent.run") ||
          (stepIdx === 1 && sp.name !== "agent.run") ||
          stepIdx === 2;

        const keyAttrs = [];
        const a = sp.attributes || {};
        if (sp.name === "rag.retrieve") {
          const simBad = rulesEvaluated && (Number(a["rag.max_similarity"]) < 0.35 || !(a["rag.doc_ids"] || []).length);
          keyAttrs.push(
            `"rag.max_similarity": <span class="${simBad ? "j-bad" : "j-ok"}">${Number(a["rag.max_similarity"]).toFixed(4)}</span>`,
            `"rag.doc_ids": <span class="${simBad ? "j-bad" : "j-ok"}">${esc(JSON.stringify(a["rag.doc_ids"] || []))}</span>`,
            `"rag.index_version": "${esc(a["rag.index_version"])}"`
          );
        } else if (sp.name === "tool.execute") {
          const loopBad = rulesEvaluated && affected.has(sp.span_id);
          keyAttrs.push(
            `"tool.name": "${esc(a["tool.name"])}"`,
            `"tool.args_hash": "<span class="${loopBad ? "j-bad" : "j-ok"}">${esc(a["tool.args_hash"])}</span>"`,
            `"tool.status": "${esc(a["tool.status"])}"`,
            `"tool.retry_attempt": ${a["tool.retry_attempt"]}`
          );
        } else if (sp.name === "llm.call") {
          const tokBad = rulesEvaluated && Number(a["gen_ai.usage.input_tokens"]) >= cutoffTokens;
          keyAttrs.push(
            `"gen_ai.usage.input_tokens": <span class="${tokBad ? "j-bad" : "j-ok"}">${a["gen_ai.usage.input_tokens"]}</span>`,
            `"llm.prompt_version": "${esc(a["llm.prompt_version"])}"`,
            `"llm.ttft_ms": ${Number(a["llm.ttft_ms"]).toFixed(1)}`
          );
        } else {
          keyAttrs.push(
            `"http.response.status_code": ${a["http.response.status_code"] ?? 200}`,
            `"prompt.template_version": "${esc(a["prompt.template_version"] || summary.prompt_version)}"`
          );
        }

        const parentHtml = sp.parent_span_id
          ? `"<span class="j-pid">${esc(sp.parent_span_id)}</span>"`
          : `null`;

        return `<div class="jsonl-line ${isCulprit ? "hl-culprit" : isStepActive ? "hl-step" : ""}">` +
          `{"name":"${esc(sp.name)}", "trace_id":"<span class="j-tid">${esc(sp.trace_id.slice(0, 12))}…</span>", ` +
          `"span_id":"<span class="j-sid">${esc(sp.span_id)}</span>", "parent_span_id":${parentHtml}, ` +
          `"status_code":"${esc(sp.status_code)}", "duration_ms":${sp.duration_ms}, "attributes":{${keyAttrs.join(", ")}}}</div>`;
      })
      .join("");
  }

  const treeBox = document.getElementById("wt-tree-rebuild");
  if (treeBox) {
    treeBox.classList.toggle("active-rebuild", stepIdx >= 4);
    const treeLines = (detail.trace.waterfall || []).map((w) => {
      const prefix = w.depth === 0 ? "ROOT " : "  └─ ";
      const mark =
        rulesEvaluated && w.span.span_id === diag.culprit_span_id
          ? "  ◀ CULPRIT"
          : rulesEvaluated && affected.has(w.span.span_id)
            ? "  ◀ LOOP"
            : "";
      return `${prefix}${w.span.name} [span=${w.span.span_id}, parent=${w.span.parent_span_id || "null"}, offset=${w.offset_ms.toFixed(2)}ms, dur=${w.span.duration_ms.toFixed(2)}ms]${mark}`;
    });
    treeBox.innerHTML =
      `<strong>${stepIdx >= 4 ? "Reconstructed by TraceTree.from_spans():" : "Target tree (rebuilt offline at Step 5):"}</strong>\n` +
      `<div style="white-space:pre-wrap;margin-top:0.35rem;">${esc(treeLines.join("\n"))}</div>`;
  }

  const jsonlNote = document.getElementById("wt-jsonl-note");
  if (jsonlNote) {
    jsonlNote.textContent =
      `Notice line ${orderedEnd.length}: agent.run (parent_span_id=null) is appended last because child blocks exit before the root span closes. TraceTree.from_spans() groups flat lines by trace_id, links each parent_span_id to its parent, and sorts siblings by start_time_ns.`;
  }

  // Pane 2: Live 4-Row Rule Evaluation Table
  const ragSpan = spans.find((s) => s.name === "rag.retrieve");
  const toolSpans = spans.filter((s) => s.name === "tool.execute");
  const llmSpan = spans.find((s) => s.name === "llm.call");

  const maxSim = Number(ragSpan?.attributes?.["rag.max_similarity"] ?? 1.0);
  const docCount = (ragSpan?.attributes?.["rag.doc_ids"] || []).length;
  const r1Fires = maxSim < 0.35 || docCount === 0;

  const hashCounts = {};
  for (const ts of toolSpans) {
    const h = String(ts.attributes?.["tool.args_hash"] || "");
    if (h) hashCounts[h] = (hashCounts[h] || 0) + 1;
  }
  const topHashEntry = Object.entries(hashCounts).sort((a, b) => b[1] - a[1])[0] || ["—", 0];
  const r2Fires = topHashEntry[1] >= 3;

  const inTok = Number(llmSpan?.attributes?.["gen_ai.usage.input_tokens"] ?? summary.input_tokens);
  const tokMult = (inTok / Math.max(1, state.baselineTokens)).toFixed(2);
  const r3Fires = inTok >= cutoffTokens;

  const evalBadge = document.getElementById("wt-eval-badge");
  if (evalBadge) {
    evalBadge.textContent = rulesEvaluated
      ? diag.is_failure
        ? `1 rule fired`
        : `0 rules fired`
      : `Pending Step 6`;
    evalBadge.className = "tag " + (!rulesEvaluated ? "tag-slate" : diag.is_failure ? "tag-fail" : "tag-pass");
  }

  const evalRows = [
    {
      name: "Rule 1 · Retrieval",
      span: `rag.retrieve ${(ragSpan?.span_id || "").slice(0, 8)}…`,
      obs: `max_sim=${maxSim.toFixed(4)}, doc_ids=${docCount}`,
      thresh: "< 0.35 or empty",
      fires: r1Fires,
      ready: rulesEvaluated,
    },
    {
      name: "Rule 2 · Tool Loop",
      span: `tool.execute ×${toolSpans.length}`,
      obs: `same hash=${topHashEntry[1]}× (${topHashEntry[0].slice(0, 8)}…)`,
      thresh: ">= 3 identical",
      fires: r2Fires,
      ready: rulesEvaluated,
    },
    {
      name: "Rule 3 · Input Tokens",
      span: `llm.call ${(llmSpan?.span_id || "").slice(0, 8)}…`,
      obs: `${inTok} (${tokMult}× of ${state.baselineTokens})`,
      thresh: `>= ${cutoffTokens} (3×)`,
      fires: r3Fires,
      ready: rulesEvaluated,
    },
    {
      name: "Ref · HTTP Status",
      span: "agent.run response",
      obs: `HTTP ${summary.http_status_code}, ${summary.response_length_chars ?? "—"} chars`,
      thresh: "status >= 400 or < 20c",
      fires: false,
      ready: stepIdx >= 3,
      isRef: true,
    },
  ];

  const evalBody = document.getElementById("wt-eval-tbody");
  if (evalBody) {
    evalBody.innerHTML = evalRows
      .map((r) => {
        let badge = `<span class="tag tag-slate">Pending</span>`;
        if (r.ready) {
          if (r.fires) badge = `<span class="tag tag-fail">FIRES</span>`;
          else if (r.isRef && diag.is_failure) badge = `<span class="tag tag-slate">PASS (no alert)</span>`;
          else badge = `<span class="tag tag-pass">PASS</span>`;
        }
        return `<tr>
          <td><strong>${esc(r.name)}</strong></td>
          <td class="mono" style="font-size:0.7rem;">${esc(r.span)}</td>
          <td class="mono" style="font-size:0.7rem;">${esc(r.obs)}</td>
          <td class="mono" style="font-size:0.7rem;">${esc(r.thresh)}</td>
          <td>${badge}</td>
        </tr>`;
      })
      .join("");
  }

  const evalNote = document.getElementById("wt-eval-note");
  if (evalNote) {
    evalNote.textContent =
      "Precedence: diagnose_trace() evaluates Rule 1 → Rule 2 → Rule 3 in order. The first finding sets the primary classification and culprit_span_id; any additional triggered rules on the same trace are preserved in secondary_findings.";
  }

  // Pane 3: Real Python Code Excerpt synced to scenario
  const excerpt = STEP_CODE_EXCERPTS[state.flowScenario] || STEP_CODE_EXCERPTS.HEALTHY;
  const codeTitle = document.getElementById("wt-code-title");
  const codeFile = document.getElementById("wt-code-file");
  const codeBlock = document.getElementById("wt-code-block");
  const codeNote = document.getElementById("wt-code-note");
  if (codeTitle) codeTitle.textContent = excerpt.title;
  if (codeFile) codeFile.textContent = excerpt.file;
  if (codeBlock) codeBlock.textContent = excerpt.code;
  if (codeNote) codeNote.textContent = excerpt.note;
}

function updateFlowStageUI(stageIdx, rec) {
  if (!rec || !rec.detail) return;
  const { summary, detail } = rec;
  const diag = detail.diagnosis;
  const spans = detail.trace.spans || [];
  const rootSpan = spans.find((s) => s.name === "agent.run") || spans[0];
  const cutoffTokens = +(state.baselineTokens * 3.0).toFixed(1);

  const stageNames = [
    `Root agent.run opens (SpanKind.SERVER) — mints trace_id=${summary.trace_id.slice(0, 12)}… and span_id=${(rootSpan?.span_id || "").slice(0, 12)}… in OTel ContextVar.`,
    `Child spans inherit trace_id and set parent_span_id=${(rootSpan?.span_id || "").slice(0, 12)}… (rag.retrieve, tool.execute ×${summary.tool_span_count}, llm.call). All emit with StatusCode.OK.`,
    `SimpleSpanProcessor.on_end() appends ${summary.span_count} JSON lines in end-order (children first, agent.run last). No LLM response text is written to span attributes.`,
    `agent.run returns HTTP ${summary.http_status_code} (${summary.response_length_chars ?? "—"} chars). Status-code check sees 200 OK and non-empty body, firing 0 alerts.`,
    `Offline: load_traces_from_jsonl() parses each line into SpanRecord(extra="forbid"); TraceTree.from_spans() groups by trace_id and links parent_span_id → span_id.`,
    diag.is_failure
      ? `Rules evaluate on the rebuilt tree: ${diag.classification} fires on span_id=${diag.culprit_span_id} (${diag.waterfall_path}).`
      : `Rules evaluate on the rebuilt tree: 0 rules fire (max_sim=${summary.max_similarity?.toFixed(4)}, tools=${summary.tool_span_count}×, in_tok=${summary.input_tokens} < ${cutoffTokens}).`,
  ];

  const badge = document.getElementById("flow-stage-badge");
  const text = document.getElementById("flow-stage-text");
  const timing = document.getElementById("flow-stage-timing");
  const idx = Math.max(0, Math.min(5, stageIdx));

  if (badge) {
    badge.textContent = `STEP 0${idx + 1} / 06`;
    badge.className = "tag " + (idx === 5 && diag.is_failure ? "tag-fail" : "tag-accent");
  }
  if (text) text.textContent = stageNames[idx];
  if (timing) {
    timing.textContent = `trace_id=${summary.trace_id.slice(0, 12)}… · ${summary.total_duration_ms.toFixed(0)} ms · ${formatUsd(summary.total_cost_usd)}`;
  }

  document.querySelectorAll("#flow-stepper-rail .step-pill").forEach((pill) => {
    const s = Number(pill.dataset.step);
    pill.classList.remove("active", "active-fail");
    pill.setAttribute("aria-selected", String(s === idx));
    if (s === idx) {
      pill.classList.add(idx === 5 && diag.is_failure ? "active-fail" : "active");
    }
  });
}

function positionPulseForProgress(p) {
  const pulseMain = document.getElementById("pulse-main");
  const pulseHttp = document.getElementById("pulse-http");
  const rec = getFlowTraceRecord(state.flowScenario);
  const isFailure = rec?.detail?.diagnosis?.is_failure || false;

  // Waypoints along the true hierarchy:
  // 0..1: agent.run root (140,92) -> rag.retrieve (157,214)
  // 1..2: rag.retrieve (157,214) -> tool.execute (367,214) [orbits on tool loop] -> llm.call (589,214)
  // 2..3: llm.call (589,214) -> JSONLSpanExporter (924,107)
  // 3..4: JSONLSpanExporter (924,107) -> TraceTree + 3 Rules (924,223)
  // 4..5: TraceTree + 3 Rules (924,223) -> OTel Verdict (832,330)
  let cx = 140;
  let cy = 92;

  if (p < 1.0) {
    cx = 140 + p * 17;
    cy = 92 + p * 122;
  } else if (p < 2.0) {
    const f = p - 1.0;
    if (state.flowScenario === "AGENT_TOOL_LOOP" && f >= 0.35 && f <= 0.78) {
      // Smooth 4-revolution loop centered at tool.execute (367, 214)
      const u = (f - 0.35) / 0.43;
      const env = Math.sin(Math.min(1, u * 6) * (Math.PI / 2)) * Math.sin(Math.min(1, (1 - u) * 6) * (Math.PI / 2));
      const ang = u * Math.PI * 8;
      cx = 367 + Math.sin(ang) * 32 * env;
      cy = 214 + (1 - Math.cos(ang)) * 28 * env;
    } else if (f < 0.35) {
      const g = f / 0.35;
      cx = 157 + g * (367 - 157);
      cy = 214;
    } else if (state.flowScenario === "AGENT_TOOL_LOOP") {
      const g = (f - 0.78) / 0.22;
      cx = 367 + g * (589 - 367);
      cy = 214;
    } else if (f < 0.5) {
      const g = f / 0.5;
      cx = 157 + g * (367 - 157);
      cy = 214;
    } else {
      const g = (f - 0.5) / 0.5;
      cx = 367 + g * (589 - 367);
      cy = 214;
    }
  } else if (p < 3.0) {
    const f = p - 2.0;
    cx = 589 + f * (924 - 589);
    cy = 214 - f * (214 - 107);
  } else if (p < 4.0) {
    const f = p - 3.0;
    cx = 924;
    cy = 107 + f * (223 - 107);
  } else {
    const f = Math.min(1, p - 4.0);
    if (f < 0.45) {
      cx = 924;
      cy = 223 + (f / 0.45) * 77;
    } else if (f < 0.78) {
      cx = 924 - ((f - 0.45) / 0.33) * 92;
      cy = 300;
    } else {
      cx = 832;
      cy = 300 + ((f - 0.78) / 0.22) * 34;
    }
  }

  if (pulseMain) {
    pulseMain.setAttribute("cx", cx.toFixed(1));
    pulseMain.setAttribute("cy", cy.toFixed(1));
    // Stays neutral teal until Step 6 (p >= 5.0)
    pulseMain.setAttribute("fill", p >= 5.0 && isFailure ? "#DC2626" : "#0E7490");
  }

  // Green HTTP 200 pulse drops from root agent.run (x=44, y=124) into Status-Code Check at Step 4 (p >= 3.0)
  if (pulseHttp) {
    if (p >= 3.0) {
      const hp = Math.min(1, (p - 3.0) / 1.0);
      let hx = 44;
      let hy = 124;
      if (hp < 0.45) {
        hy = 124 + (hp / 0.45) * 176;
      } else if (hp < 0.85) {
        hx = 44 + ((hp - 0.45) / 0.4) * 234;
        hy = 300;
      } else {
        hx = 278;
        hy = 300 + ((hp - 0.85) / 0.15) * 26;
      }
      pulseHttp.setAttribute("cx", hx.toFixed(1));
      pulseHttp.setAttribute("cy", hy.toFixed(1));
      pulseHttp.setAttribute("opacity", "1");
    } else {
      pulseHttp.setAttribute("opacity", "0");
    }
  }
}

function setFlowStep(stepIdx, stopPlayback = true) {
  const clamped = Math.max(0, Math.min(5, stepIdx));
  if (stopPlayback && state.flowPlaying) {
    state.flowPlaying = false;
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    const playBtn = document.getElementById("btn-flow-play");
    if (playBtn) {
      playBtn.textContent = "Play";
      playBtn.setAttribute("aria-pressed", "false");
    }
  }
  state.flowStep = clamped;
  state.flowProgress = clamped;
  state.lastRenderedStep = clamped;
  populateFlowDiagram(state.flowScenario, clamped);
  positionPulseForProgress(clamped === 5 ? 5.0 : clamped + 0.05);
}

function stepFlowAnimation(ts) {
  if (!state.flowLastTs) state.flowLastTs = ts;
  const dt = Math.min(0.1, (ts - state.flowLastTs) / 1000);
  state.flowLastTs = ts;

  if (state.flowPlaying) {
    state.flowProgress = Math.min(5.2, state.flowProgress + dt * 0.48);
  }

  const currentStep = Math.min(5, Math.floor(state.flowProgress));
  positionPulseForProgress(state.flowProgress);

  if (currentStep !== state.lastRenderedStep) {
    state.flowStep = currentStep;
    state.lastRenderedStep = currentStep;
    populateFlowDiagram(state.flowScenario, currentStep);
  }

  if (state.flowPlaying && state.flowProgress < 5.2) {
    state.rafId = requestAnimationFrame(stepFlowAnimation);
  } else if (state.flowPlaying) {
    state.flowPlaying = false;
    state.rafId = null;
    const playBtn = document.getElementById("btn-flow-play");
    if (playBtn) {
      playBtn.textContent = "Play";
      playBtn.setAttribute("aria-pressed", "false");
    }
  }
}

function bindFlowControls() {
  const playBtn = document.getElementById("btn-flow-play");
  const replayBtn = document.getElementById("btn-flow-replay");
  const prevBtn = document.getElementById("btn-flow-prev");
  const nextBtn = document.getElementById("btn-flow-next");
  const jumpBtn = document.getElementById("btn-flow-jump");

  function syncPlayBtn() {
    playBtn.textContent = state.flowPlaying ? "Pause" : "Play";
    playBtn.setAttribute("aria-pressed", String(state.flowPlaying));
  }

  document.querySelectorAll("#flow-scenario-btns .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#flow-scenario-btns .tab-btn").forEach((b) => {
        b.classList.remove("active", "active-fail");
      });
      const scen = btn.dataset.scenario;
      btn.classList.add(scen === "HEALTHY" ? "active" : "active-fail");
      state.flowScenario = scen;
      setFlowStep(5, true);
    });
  });

  document.querySelectorAll("#flow-stepper-rail .step-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      setFlowStep(Number(pill.dataset.step), true);
    });
  });

  prevBtn.addEventListener("click", () => setFlowStep(state.flowStep - 1, true));
  nextBtn.addEventListener("click", () => setFlowStep(state.flowStep + 1, true));

  playBtn.addEventListener("click", () => {
    if (state.flowPlaying) {
      state.flowPlaying = false;
      if (state.rafId) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
      }
      syncPlayBtn();
      return;
    }
    if (state.flowProgress >= 5.0) {
      state.flowProgress = 0;
      state.flowStep = 0;
      state.lastRenderedStep = -1;
    }
    state.flowPlaying = true;
    state.flowLastTs = 0;
    syncPlayBtn();
    state.rafId = requestAnimationFrame(stepFlowAnimation);
  });

  replayBtn.addEventListener("click", () => {
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.flowProgress = 0;
    state.flowStep = 0;
    state.lastRenderedStep = -1;
    state.flowPlaying = true;
    state.flowLastTs = 0;
    syncPlayBtn();
    state.rafId = requestAnimationFrame(stepFlowAnimation);
  });

  jumpBtn.addEventListener("click", () => {
    const rec = getFlowTraceRecord(state.flowScenario);
    if (!rec) return;
    selectTrace(rec.summary.trace_id, true);
    document.getElementById("workbench").scrollIntoView({ behavior: REDUCED_MOTION ? "auto" : "smooth" });
  });

  syncPlayBtn();
}

/* ============================================================================
 * §03 TRACE WATERFALL WORKBENCH
 * ========================================================================== */

function renderTraceList() {
  const listEl = document.getElementById("trace-list");
  const visible = state.traces.filter((t) =>
    state.filter === "ALL" ? true : t.classification === state.filter
  );
  document.getElementById("trace-count-badge").textContent = `${visible.length}`;

  if (!visible.length) {
    listEl.innerHTML = `<div style="padding:1.5rem;text-align:center;color:var(--ink-muted);" class="mono">No traces match filter.</div>`;
    return;
  }

  listEl.innerHTML = visible
    .map((t) => {
      const isSelected = t.trace_id === state.selectedTraceId;
      const cls = `trace-row ${isSelected ? "selected" : ""} ${t.is_failure ? "is-fail" : ""}`;
      const badgeCls = t.is_failure ? "tag-fail" : "tag-pass";
      const marker = t.is_failure ? "✕ " : "✓ ";
      return `<div class="${cls}" data-id="${esc(t.trace_id)}" role="button" tabindex="0" aria-pressed="${isSelected}">
        <div class="trace-row-top">
          <span class="mono" style="font-size:0.72rem;font-weight:700;">${esc(t.case_id)}</span>
          <div style="display:flex;gap:0.28rem;">
            <span class="tag tag-slate">HTTP ${t.http_status_code}</span>
            <span class="tag ${badgeCls}">${marker}${esc(shortClass(t.classification))}</span>
          </div>
        </div>
        <div class="trace-query" title="${esc(t.query)}">${esc(t.query || "(no query)")}</div>
        <div class="trace-meta">
          <span>${t.span_count} spans</span>
          <span>${t.total_duration_ms.toFixed(0)} ms</span>
          <span>${t.input_tokens} in-tok</span>
          <span>${formatUsd(t.total_cost_usd)}</span>
        </div>
      </div>`;
    })
    .join("");

  listEl.querySelectorAll(".trace-row").forEach((el) => {
    const activate = () => selectTrace(el.dataset.id, true);
    el.addEventListener("click", activate);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
  });
}

function selectTrace(traceId, updateHash = false) {
  const detail = state.detailsById[traceId];
  if (!detail) return;
  state.selectedTraceId = traceId;
  state.selectedSpanId =
    detail.diagnosis.culprit_span_id ||
    detail.trace.root_span_id ||
    detail.trace.spans?.[0]?.span_id ||
    null;

  if (updateHash && typeof history !== "undefined") {
    history.replaceState(null, "", `#trace=${encodeURIComponent(traceId)}`);
  }

  renderTraceList();
  renderDetail();
}

function computeBarCoords(offsetMs, durationMs, totalMs, mode) {
  const safeTotal = Math.max(totalMs, 0.001);
  if (mode === "linear") {
    const leftPct = Math.min(98, (offsetMs / safeTotal) * 100);
    const widthPct = Math.max(1.4, Math.min(100 - leftPct, (durationMs / safeTotal) * 100));
    return { leftPct, widthPct };
  }
  const k = 10;
  const maxLog = Math.log1p(safeTotal * k);
  const startPos = (Math.log1p(Math.max(0, offsetMs) * k) / maxLog) * 100;
  const endPos = (Math.log1p(Math.max(0, offsetMs + durationMs) * k) / maxLog) * 100;
  const leftPct = Math.min(96, startPos);
  const widthPct = Math.max(2.4, Math.min(100 - leftPct, endPos - leftPct));
  return { leftPct, widthPct };
}

function buildAxisTicks(totalMs, mode) {
  if (mode === "linear") {
    return [
      "0 ms",
      `${(totalMs * 0.25).toFixed(0)} ms`,
      `${(totalMs * 0.5).toFixed(0)} ms`,
      `${(totalMs * 0.75).toFixed(0)} ms`,
      `${totalMs.toFixed(0)} ms`,
    ];
  }
  const k = 10;
  const maxLog = Math.log1p(Math.max(totalMs, 0.001) * k);
  return [0, 0.25, 0.5, 0.75, 1.0].map((f) => {
    const ms = Math.expm1(f * maxLog) / k;
    if (ms === 0) return "0 ms";
    return ms < 10 ? `${ms.toFixed(1)} ms` : `${ms.toFixed(0)} ms`;
  });
}

function renderDetail() {
  const container = document.getElementById("detail-panel");
  const detail = state.detailsById[state.selectedTraceId];
  if (!detail) {
    container.innerHTML = `<p class="mono" style="color:var(--ink-muted);text-align:center;padding:3rem 1rem;">Select any trace from the list to inspect its OpenTelemetry span waterfall.</p>`;
    return;
  }

  const diag = detail.diagnosis;
  const trace = detail.trace;
  const benchRec = detail.benchmark_record;
  const affected = new Set(diag.affected_span_ids || []);
  const totalMs = Math.max(trace.total_duration_ms, 0.001);
  const ticks = buildAxisTicks(totalMs, state.waterfallScale);

  const selectedWf =
    trace.waterfall.find((w) => w.span.span_id === state.selectedSpanId) || trace.waterfall[0];
  const selectedSpan = selectedWf ? selectedWf.span : null;
  const anomalousKeys = new Set(Object.keys(diag.anomalous_attributes || {}));

  let loopIndex = 0;
  const wfRowsHtml = trace.waterfall
    .map((item) => {
      const sp = item.span;
      const isPrimaryCulprit = sp.span_id === diag.culprit_span_id;
      const isAffected = isPrimaryCulprit || affected.has(sp.span_id);
      if (isAffected && sp.name === "tool.execute") loopIndex += 1;
      const isSelected = sp.span_id === state.selectedSpanId;
      const { leftPct, widthPct } = computeBarCoords(
        item.offset_ms,
        sp.duration_ms,
        totalMs,
        state.waterfallScale
      );
      const indent = item.depth * 14;
      const badgeHtml = isPrimaryCulprit
        ? '<span class="tag tag-fail">✕ CULPRIT</span>'
        : isAffected
          ? `<span class="tag tag-fail">✕ LOOP #${loopIndex}</span>`
          : "";

      return `<div class="wf-row ${isAffected ? "culprit-span" : ""} ${isSelected ? "selected-span" : ""}" data-span-id="${esc(sp.span_id)}" role="button" tabindex="0" aria-pressed="${isSelected}">
        <div class="wf-name" style="padding-left:${indent}px">
          <span>${item.depth > 0 ? "└ " : ""}${esc(sp.name)}</span>
          ${badgeHtml}
        </div>
        <div class="wf-track" title="offset=${item.offset_ms.toFixed(2)} ms · duration=${sp.duration_ms.toFixed(2)} ms">
          <div class="wf-bar ${spanBarClass(sp.name, isAffected)}" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%;"></div>
        </div>
        <div class="wf-dur">${sp.duration_ms < 10 ? sp.duration_ms.toFixed(2) : sp.duration_ms.toFixed(1)} ms</div>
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
          return `<div class="${isBad ? "attr-anomalous-key" : "attr-key"}">${isBad ? "✕ " : ""}${esc(k)}</div>
                  <div class="${isBad ? "attr-anomalous-val" : "attr-val"}">${esc(valStr)}</div>`;
        })
        .join("")
    : "";

  const statusCheckVerdict = benchRec
    ? benchRec.baseline_is_failure
      ? "Alert fired"
      : `No alert (HTTP ${diag.http_status_code} · ${benchRec.response_length_chars} chars)`
    : `HTTP ${diag.http_status_code}`;

  const scaleCaption =
    state.waterfallScale === "log"
      ? `Log axis: x = log1p(10·t_ms) / log1p(10·total_ms). log1p maps 0→0 cleanly and k=10 places the knee near 0.1 ms so sub-ms spans stay visible (half the track covers the first ${ticks[2]}). Compare start positions and read durations from the right column — early short spans render wider than later long spans (e.g., on loop traces, a ~60 ms early loop spans ~41% of the track while a 2,000 ms LLM call spans ~35%); minimum bar width is clamped to 2.4%.`
      : `Linear axis: positions scale linearly with wall time, with a 1.4% minimum bar clamp so sub-millisecond spans remain clickable (a 0.14 ms span renders wider than its true proportion).`;

  container.innerHTML = `
    <div class="rca-banner ${diag.is_failure ? "failure" : "healthy"}">
      <div class="rca-banner-head">
        <div style="display:flex;gap:0.4rem;align-items:center;flex-wrap:wrap;">
          <span class="tag ${diag.is_failure ? "tag-fail" : "tag-pass"}">${diag.is_failure ? "✕ SILENT-200 FAULT" : "✓ NO RULE FIRED"} · ${esc(diag.classification)}</span>
          <span class="tag tag-slate">HTTP ${diag.http_status_code}</span>
          ${benchRec ? `<span class="tag tag-accent">${esc(benchRec.case_id)}</span>` : ""}
        </div>
        <button class="btn btn-secondary" id="btn-copy-link" type="button" style="font-size:0.72rem;padding:0.28rem 0.6rem;">Copy #trace Link</button>
      </div>
      <div class="trace-meta" style="margin-bottom:0.45rem;color:var(--ink);">
        <span><strong>trace_id:</strong> ${esc(trace.trace_id)}</span>
        <span>·</span>
        <span><strong>Status-code check:</strong> ${esc(statusCheckVerdict)}</span>
        <span>·</span>
        <span><strong>Culprit Span:</strong> ${esc(diag.culprit_span_id || "none")}</span>
        <span>·</span>
        <span><strong>Path:</strong> ${esc(diag.waterfall_path || "agent.run")}</span>
      </div>
      <ul class="rca-evidence">
        ${(diag.evidence || []).map((e) => `<li>${esc(e)}</li>`).join("")}
      </ul>
      <div class="remediation-box"><strong>Rule template remediation:</strong> ${esc(diag.remediation)}</div>
    </div>

    <div class="wf-box">
      <div class="wf-head">
        <div>Span Waterfall (${trace.spans.length} spans · ${state.waterfallScale === "log" ? "log axis" : "linear axis"})</div>
        <div class="wf-axis">${ticks.map((t) => `<span>${esc(t)}</span>`).join("")}</div>
        <div style="text-align:right">Duration</div>
      </div>
      ${wfRowsHtml}
      <div class="wf-scale-note">${esc(scaleCaption)}</div>
    </div>

    ${
      selectedSpan
        ? `<div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.35rem;">
              <h3 style="font-size:0.9rem;font-weight:800;">Span Attributes · <span class="mono">${esc(selectedSpan.name)}</span></h3>
              <span class="mono" style="font-size:0.69rem;color:var(--ink-muted);">span_id=${esc(selectedSpan.span_id)} · parent=${esc(selectedSpan.parent_span_id || "root")} · kind=${esc(selectedSpan.kind)}</span>
            </div>
            <div class="attr-legend">
              <span><strong style="color:var(--fail);">✕ red key</strong> = attribute cited by the triggered diagnostic rule</span>
              <span>kind: SERVER (agent root) · CLIENT (tool &amp; LLM calls) · INTERNAL (in-process retrieval)</span>
            </div>
            <div class="attr-grid">${attrRowsHtml}</div>
          </div>`
        : ""
    }
  `;

  container.querySelectorAll(".wf-row").forEach((row) => {
    const activate = () => {
      state.selectedSpanId = row.dataset.spanId;
      renderDetail();
    };
    row.addEventListener("click", activate);
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
  });

  const copyBtn = document.getElementById("btn-copy-link");
  if (copyBtn) {
    copyBtn.addEventListener("click", () => {
      const url = `${window.location.origin}${window.location.pathname}#trace=${encodeURIComponent(trace.trace_id)}`;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(() => {
          copyBtn.textContent = "Copied Link ✓";
          setTimeout(() => {
            copyBtn.textContent = "Copy #trace Link";
          }, 1500);
        });
      }
    });
  }
}

/* ============================================================================
 * §04 RECORDED 30-TRACE EVAL CHARTS, STRIP PLOTS & TABLES
 * ========================================================================== */

function renderStripPlotSvg({ values, faultPredicate, minVal, maxVal, threshold, secondaryLine, ticks }) {
  const W = 480;
  const H = 54;
  const padL = 14;
  const padR = 14;
  const plotW = W - padL - padR;
  const yAxis = 34;

  const toX = (v) => padL + ((Math.max(minVal, Math.min(maxVal, v)) - minVal) / Math.max(1e-9, maxVal - minVal)) * plotW;

  const tX = toX(threshold);
  const secHtml = secondaryLine
    ? (() => {
        const sx = toX(secondaryLine.value);
        return `<line x1="${sx.toFixed(1)}" y1="6" x2="${sx.toFixed(1)}" y2="${yAxis + 4}" stroke="#0E7490" stroke-width="1.6" stroke-dasharray="3 2" />
                <text x="${(sx + 4).toFixed(1)}" y="13" font-family="Martian Mono, monospace" font-size="8.5" font-weight="700" fill="#0E7490">${esc(secondaryLine.label)}</text>`;
      })()
    : "";

  const dotsHtml = values
    .map((item, i) => {
      const x = toX(item.value);
      const isFault = faultPredicate(item);
      // Deterministic vertical spread across 13 slots so co-located points stay distinguishable
      const slot = ((i * 5) % 13) - 6;
      const y = (isFault ? 21 : 23) + slot * 1.45;
      const xOff = isFault ? 0 : (((i % 3) - 1) * 1.2);
      return `<circle cx="${(x + xOff).toFixed(1)}" cy="${y.toFixed(1)}" r="3.1" fill="${isFault ? "#DC2626" : "#059669"}" fill-opacity="0.82" stroke="#0F172A" stroke-width="0.8"><title>${esc(item.case_id)}: ${item.value}</title></circle>`;
    })
    .join("");

  const ticksHtml = ticks
    .map((tk) => {
      const x = toX(tk.value);
      return `<line x1="${x.toFixed(1)}" y1="${yAxis}" x2="${x.toFixed(1)}" y2="${yAxis + 4}" stroke="#475569" stroke-width="1.2" />
              <text x="${x.toFixed(1)}" y="${H - 3}" text-anchor="${tk.anchor || "middle"}" font-family="Martian Mono, monospace" font-size="8.5" fill="#475569">${esc(tk.label)}</text>`;
    })
    .join("");

  return `<svg class="strip-plot-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Observed 30-trace strip plot">
    <line x1="${padL}" y1="${yAxis}" x2="${W - padR}" y2="${yAxis}" stroke="#475569" stroke-width="1.4" />
    ${secHtml}
    <line x1="${tX.toFixed(1)}" y1="4" x2="${tX.toFixed(1)}" y2="${yAxis + 5}" stroke="#DC2626" stroke-width="2" stroke-dasharray="4 3" />
    <text x="${Math.min(W - 64, tX + 4).toFixed(1)}" y="13" font-family="Martian Mono, monospace" font-size="8.5" font-weight="700" fill="#DC2626">cutoff ${threshold}</text>
    ${dotsHtml}
    ${ticksHtml}
  </svg>`;
}

function renderBenchmarkSection() {
  const b = state.benchmark;
  if (!b) return;
  const o = b.otel_metrics;
  const base = b.baseline_metrics;
  const s = b.summary;
  const oh = b.instrumentation_overhead;
  const traces = b.traces || [];

  // 1. Confusion Matrix (computed from b.traces)
  const classes = [
    "HEALTHY",
    "BAD_RETRIEVAL_STALE_INDEX",
    "AGENT_TOOL_LOOP",
    "PROMPT_REGRESSION_TOKEN_BLOAT",
  ];
  const cmBody = document.querySelector("#confusion-matrix-table tbody");
  if (cmBody) {
    cmBody.innerHTML = classes
      .map((gt) => {
        const cells = classes
          .map((pred) => {
            const count = traces.filter((t) => t.ground_truth === gt && t.otel_classification === pred).length;
            const cls = gt === pred ? "cm-diag" : count === 0 ? "cm-zero" : "";
            return `<td class="${cls}">${count}</td>`;
          })
          .join("");
        return `<tr><td><strong>${esc(shortClass(gt))}</strong></td>${cells}</tr>`;
      })
      .join("");
  }

  // 2. Comparison Bars
  const barsEl = document.getElementById("comparison-bars");
  if (barsEl) {
    const baseCatchPct = Math.round(base.silent_200_catch_rate * 100);
    const otelCatchPct = Math.round(o.silent_200_catch_rate * 100);
    const items = [
      {
        label: `Silent-200 Faults Caught (${s.failure_count} injected faults)`,
        delta: `${base.silent_200_caught}/${s.failure_count} → ${o.silent_200_caught}/${s.failure_count}`,
        basePct: base.silent_200_catch_rate * 100,
        baseTxt: `Status-code check: ${base.silent_200_caught}/${s.failure_count} (${baseCatchPct}%)`,
        otelPct: o.silent_200_catch_rate * 100,
        otelTxt: `OTel span rules: ${o.silent_200_caught}/${s.failure_count} (${otelCatchPct}%)`,
        otelClass: "bar-up",
      },
      {
        label: `Fault Detection F1 (TP=${o.tp}, FP=${o.fp}, FN=${o.fn})`,
        delta: `Status check: n/a (precision undefined) · OTel: ${o.f1.toFixed(3)}`,
        basePct: 0,
        baseTxt: `Status-code check F1: n/a (precision undefined, recall ${base.recall.toFixed(3)})`,
        otelPct: o.f1 * 100,
        otelTxt: `OTel span rules F1: ${o.f1.toFixed(3)} (planted fixture)`,
        otelClass: "bar-teal",
      },
    ];

    barsEl.innerHTML = items
      .map(
        (it) => `<div class="bar-row">
          <div class="bar-meta"><span>${esc(it.label)}</span><span class="mono" style="font-size:0.72rem;">${esc(it.delta)}</span></div>
          <div class="bar-track" style="margin-bottom:4px;">
            ${
              it.basePct > 0
                ? `<div class="bar-fill bar-base" style="width:${it.basePct}%;">${esc(it.baseTxt)}</div>`
                : `<div class="bar-fill bar-base" style="width:0%;"></div><span class="bar-zero-label">${esc(it.baseTxt)}</span>`
            }
          </div>
          <div class="bar-track"><div class="bar-fill ${it.otelClass}" style="width:${it.otelPct}%;">${esc(it.otelTxt)}</div></div>
        </div>`
      )
      .join("");
  }

  // 3. Observed Distributions — Real 30-Trace Strip Plots computed from b.traces & detailsById
  const stripEl = document.getElementById("threshold-strip-plots");
  if (stripEl && traces.length) {
    const sims = traces.map((t) => ({ case_id: t.case_id, gt: t.ground_truth, value: t.rag_max_similarity }));
    const nonStale = sims.filter((x) => x.gt !== "BAD_RETRIEVAL_STALE_INDEX");
    const nonStaleSims = nonStale.map((x) => x.value);
    const healthySims = sims.filter((x) => x.gt === "HEALTHY").map((x) => x.value);
    const minNonStaleSim = Math.min(...nonStaleSims);
    const maxNonStaleSim = Math.max(...nonStaleSims);
    const minHealthySim = Math.min(...healthySims);
    const under041 = nonStale.filter((x) => x.value < 0.41).sort((a, b) => a.value - b.value);

    // Compute exact max identical tool.args_hash repeat count per trace from exported spans
    const hashRepeatCounts = traces.map((t) => {
      const spList = state.detailsById[t.trace_id]?.trace?.spans || [];
      const counts = {};
      for (const sp of spList) {
        if (sp.name !== "tool.execute") continue;
        const h = String(sp.attributes?.["tool.args_hash"] || "");
        if (!h) continue;
        counts[h] = (counts[h] || 0) + 1;
      }
      const maxRepeat = Math.max(0, ...Object.values(counts));
      return { case_id: t.case_id, gt: t.ground_truth, value: maxRepeat };
    });
    const loopCount = hashRepeatCounts.filter((x) => x.gt === "AGENT_TOOL_LOOP").length;
    const nonLoopCount = hashRepeatCounts.length - loopCount;
    const maxLoopRep = Math.max(...hashRepeatCounts.map((x) => x.value));

    const toks = traces.map((t) => ({ case_id: t.case_id, gt: t.ground_truth, value: t.input_tokens }));
    const nonBloatToks = toks.filter((x) => x.gt !== "PROMPT_REGRESSION_TOKEN_BLOAT").map((x) => x.value);
    const bloatToks = toks.filter((x) => x.gt === "PROMPT_REGRESSION_TOKEN_BLOAT").map((x) => x.value);
    const minNonBloat = Math.min(...nonBloatToks);
    const maxNonBloat = Math.max(...nonBloatToks);
    const minBloat = Math.min(...bloatToks);
    const maxBloat = Math.max(...bloatToks);
    const cutoffTok = +(state.baselineTokens * 3.0).toFixed(1);
    const gapRatio = (minBloat / Math.max(1, maxNonBloat)).toFixed(1);
    const loMult = (minNonBloat / state.baselineTokens).toFixed(2);
    const hiNonBloatMult = (maxNonBloat / state.baselineTokens).toFixed(2);
    const loBloatMult = (minBloat / state.baselineTokens).toFixed(2);
    const hiBloatMult = (maxBloat / state.baselineTokens).toFixed(2);

    stripEl.innerHTML = `
      <div class="strip-plot-item">
        <div class="strip-plot-head">
          <span class="mono">Rule 1: rag.max_similarity (&lt; 0.35 or doc_ids == [])</span>
          <span class="mono" style="color:var(--ink-muted);">5 faults at 0.0000 vs ${nonStale.length} non-stale ${minNonStaleSim.toFixed(4)}–${maxNonStaleSim.toFixed(4)}</span>
        </div>
        ${renderStripPlotSvg({
          values: sims,
          faultPredicate: (x) => x.gt === "BAD_RETRIEVAL_STALE_INDEX",
          minVal: 0,
          maxVal: 0.8,
          threshold: 0.35,
          ticks: [
            { value: 0, label: "0.0", anchor: "start" },
            { value: 0.2, label: "0.2" },
            { value: 0.35, label: "0.35" },
            { value: 0.6, label: "0.6" },
            { value: 0.8, label: "0.8", anchor: "end" },
          ],
        })}
        <div class="strip-plot-caption">Green = non-stale (${nonStale.length}) · Red = stale-index faults (5). Margin above 0.35 is thin (${(minNonStaleSim - 0.35).toFixed(2)}): raising cutoff to 0.41 triggers Rule 1 on ${under041.length} non-stale fault traces (${under041.map((x) => `${x.case_id} ${x.value.toFixed(4)}`).join(", ")}), relabeling two loop traces and one bloat trace as STALE_INDEX via Rule 1 precedence (lowest healthy trace is ${minHealthySim.toFixed(4)}). All 5 stale faults also had doc_ids=[], so the empty-doc clause alone catches 5/5.</div>
      </div>

      <div class="strip-plot-item">
        <div class="strip-plot-head">
          <span class="mono">Rule 2: max identical tool.args_hash count (&gt;= 3)</span>
          <span class="mono" style="color:var(--ink-muted);">${nonLoopCount} traces at 1× vs ${loopCount} loop traces at ${maxLoopRep}×</span>
        </div>
        ${renderStripPlotSvg({
          values: hashRepeatCounts,
          faultPredicate: (x) => x.gt === "AGENT_TOOL_LOOP",
          minVal: 0,
          maxVal: 5,
          threshold: 3,
          ticks: [
            { value: 1, label: "1×" },
            { value: 2, label: "2×" },
            { value: 3, label: "3×" },
            { value: 4, label: "4×" },
            { value: 5, label: "5×", anchor: "end" },
          ],
        })}
        <div class="strip-plot-caption">Any repeat threshold in {2, 3, 4} isolates the same ${loopCount} loop traces (bounded by max_tool_retries=${maxLoopRep}).</div>
      </div>

      <div class="strip-plot-item">
        <div class="strip-plot-head">
          <span class="mono">Rule 3: gen_ai.usage.input_tokens (&gt;= ${cutoffTok})</span>
          <span class="mono" style="color:var(--ink-muted);">${minNonBloat}–${maxNonBloat} vs ${minBloat}–${maxBloat}</span>
        </div>
        ${renderStripPlotSvg({
          values: toks,
          faultPredicate: (x) => x.gt === "PROMPT_REGRESSION_TOKEN_BLOAT",
          minVal: 0,
          maxVal: 3300,
          threshold: cutoffTok,
          secondaryLine: { value: state.baselineTokens, label: `med ${state.baselineTokens}` },
          ticks: [
            { value: 0, label: "0", anchor: "start" },
            { value: cutoffTok, label: `${cutoffTok}` },
            { value: 1650, label: "1,650" },
            { value: 3000, label: "3,000" },
            { value: 3300, label: "3.3k", anchor: "end" },
          ],
        })}
        <div class="strip-plot-caption">All ${nonBloatToks.length} non-bloat traces sit at ${loMult}×–${hiNonBloatMult}× of median ${state.baselineTokens}; all ${bloatToks.length} bloated traces sit at ${loBloatMult}×–${hiBloatMult}× (a ${gapRatio}× gap above the highest non-bloat trace at ${maxNonBloat}). Any multiplier in (${hiNonBloatMult}×, ${loBloatMult}×] isolates the same ${bloatToks.length} traces.</div>
      </div>
    `;
  }

  // 4. Per-Scenario Breakdown Table
  const bdBody = document.querySelector("#breakdown-table tbody");
  if (bdBody) {
    bdBody.innerHTML = Object.entries(b.per_class_breakdown || {})
      .map(([cls, r]) => {
        const isOk = cls === "HEALTHY";
        return `<tr>
          <td><span class="tag ${isOk ? "tag-pass" : "tag-fail"}">${esc(shortClass(cls))}</span></td>
          <td class="mono">${r.count}</td>
          <td class="mono">${r.http_200_count}/${r.count}</td>
          <td class="mono">${r.baseline_flagged}/${r.count}</td>
          <td class="mono"><strong>${r.otel_detected_exact}/${r.count}</strong></td>
          <td class="mono">${r.mean_input_tokens.toFixed(1)}</td>
          <td class="mono">${r.mean_max_similarity.toFixed(4)}</td>
          <td class="mono">${r.mean_tool_spans.toFixed(1)}</td>
          <td class="mono">${formatUsd(r.mean_cost_usd)}</td>
        </tr>`;
      })
      .join("");
  }

  // 5. Cost by Model & Provider Table (split by provider + cohort, with effective $/1M total tokens)
  const mcBody = document.querySelector("#model-cost-table tbody");
  if (mcBody && traces.length) {
    const groups = new Map();
    for (const tr of traces) {
      const isBloat = tr.ground_truth === "PROMPT_REGRESSION_TOKEN_BLOAT";
      const shortModel = tr.model_requested.split("/").pop();
      const cohort = isBloat ? "Bloated (v2)" : "Non-bloat (H/A/B)";
      const key = `${shortModel}|||${cohort}|||${tr.provider}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(tr);
    }
    mcBody.innerHTML = Array.from(groups.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, list]) => {
        const [shortModel, cohort, provider] = key.split("|||");
        const toks = list.map((x) => x.input_tokens);
        const costs = list.map((x) => x.cost_usd);
        const totalCost = costs.reduce((acc, v) => acc + v, 0);
        const totalToks = list.reduce((acc, x) => acc + (x.input_tokens || 0) + (x.output_tokens || 0), 0);
        const effPer1M = totalToks > 0 ? (totalCost / (totalToks / 1_000_000)) : 0;
        const isBloat = cohort.includes("Bloated");
        return `<tr>
          <td><span class="tag ${isBloat ? "tag-amber" : "tag-slate"}">${esc(shortModel)} · ${esc(cohort)}</span></td>
          <td class="mono" style="font-size:0.71rem;">${esc(provider)}</td>
          <td class="mono">${list.length}</td>
          <td class="mono">${median(toks).toFixed(1)}</td>
          <td class="mono"><strong>${formatUsd(median(costs))}</strong></td>
          <td class="mono">$${effPer1M.toFixed(2)}/1M</td>
        </tr>`;
      })
      .join("");
  }

  // 6. Run Details Footnote
  const foot = document.getElementById("bench-footnote");
  if (foot) {
    const perSpanUs = Math.round(oh.overhead_per_span_ms * 1000);
    const perTraceMs = oh.overhead_per_trace_ms.toFixed(1);
    foot.innerHTML = `<strong>Run Details:</strong> Recorded on <span class="mono">${esc(b.metadata.recorded_at_utc)}</span> (${b.metadata.suite_wall_seconds}s wall clock, under $0.01 total inference spend) on a single macOS workstation / Python ${esc(b.metadata.python_version.split(".").slice(0, 2).join("."))} against <span class="mono">${esc(b.metadata.models.join(" & "))}</span> via Hugging Face Inference Router. Exported <strong>${s.total_spans_exported}</strong> spans across <strong>${s.total_traces}</strong> traces to <a href="https://github.com/ritwikareddykancharla/llm-observability-otel/blob/main/bench/results/live_otel_traces.jsonl" target="_blank" rel="noopener" style="color:var(--accent-dark);">live_otel_traces.jsonl</a>. Single-thread sync JSONL export cost: <strong>≈ ${perSpanUs} µs/span</strong> (<strong>≈ ${perTraceMs} ms/trace</strong>).`;
  }

  renderTracesExplorerTable();
}

function renderTracesExplorerTable() {
  const tbody = document.getElementById("traces-explorer-tbody");
  if (!tbody || !state.benchmark?.traces) return;

  const rows = state.benchmark.traces.filter((t) => {
    if (state.tableFilter !== "ALL" && t.ground_truth !== state.tableFilter) return false;
    if (state.tableSearch) {
      const hay = `${t.case_id} ${t.trace_id} ${t.otel_culprit_span_id || ""} ${t.model_requested} ${t.provider} ${t.ground_truth}`.toLowerCase();
      if (!hay.includes(state.tableSearch)) return false;
    }
    return true;
  });

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="mono" style="text-align:center;color:var(--ink-muted);">No matching traces found.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows
    .map((t) => {
      const isFail = t.otel_is_failure;
      const shortModel = t.model_requested.split("/").pop();
      const culpritTxt = t.otel_culprit_span_id
        ? `${shortClass(t.otel_classification)} · ${t.otel_culprit_span_id.slice(0, 10)}…`
        : "HEALTHY · null";
      const statusCheckHtml = t.baseline_is_failure
        ? `<span class="tag tag-fail">Alert</span>`
        : t.ground_truth !== "HEALTHY"
          ? `<span class="tag tag-slate">No alert (missed)</span>`
          : `<span class="tag tag-slate">No alert</span>`;
      return `<tr class="clickable-row" data-trace-id="${esc(t.trace_id)}" tabindex="0">
        <td class="mono"><strong>${esc(t.case_id)}</strong></td>
        <td class="mono">${esc(t.trace_id.slice(0, 12))}…</td>
        <td><span class="mono" style="font-size:0.72rem;">${esc(shortModel)}</span> <span style="color:var(--ink-muted);font-size:0.73rem;">(${esc(t.provider)})</span></td>
        <td class="mono">${t.http_status_code} (${t.response_length_chars}c)</td>
        <td>${statusCheckHtml}</td>
        <td><span class="tag ${isFail ? "tag-fail" : "tag-pass"}">${isFail ? "✕ " : "✓ "}${esc(culpritTxt)}</span></td>
        <td class="mono">${t.input_tokens}</td>
        <td class="mono">${t.rag_max_similarity.toFixed(4)}</td>
        <td class="mono">${t.total_duration_ms.toFixed(0)} ms</td>
        <td class="mono">${formatUsd(t.cost_usd)}</td>
      </tr>`;
    })
    .join("");

  tbody.querySelectorAll("tr.clickable-row").forEach((tr) => {
    const jump = () => {
      selectTrace(tr.dataset.traceId, true);
      document.getElementById("workbench").scrollIntoView({ behavior: REDUCED_MOTION ? "auto" : "smooth" });
    };
    tr.addEventListener("click", jump);
    tr.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        jump();
      }
    });
  });
}

function resolveTraceIdFromHash() {
  const hash = window.location.hash || "";
  const match = hash.match(/trace=([0-9a-f]+)/i);
  return match ? match[1] : null;
}

async function init() {
  bindThemeToggle();
  bindArchTabs();
  bindWorkbenchControls();
  bindFlowControls();

  try {
    const [benchmark, traceBundle] = await Promise.all([
      fetchJsonSafe("./data/results.json"),
      fetchJsonSafe("./data/traces.json"),
    ]);

    state.benchmark = benchmark;
    state.traces = traceBundle.traces || [];
    state.detailsById = traceBundle.details || {};
    state.baselineTokens =
      traceBundle.baseline_input_tokens_calibrated ||
      benchmark.calibration?.baseline_input_tokens ||
      281.5;

    const cutoffTokens = +(state.baselineTokens * 3.0).toFixed(1);
    const calNote = document.getElementById("calibration-note");
    if (calNote) {
      calNote.textContent = `Token baseline: median ${state.baselineTokens} · fires at >= ${cutoffTokens}`;
    }

    renderKpis();
    renderBenchmarkSection();

    // Initialize §02 Stepper on Failure A at Step 6 (complete verdict, ready to step or Play)
    setFlowStep(5, true);

    // Initialize §03 Waterfall from URL hash or first failure
    const hashTraceId = resolveTraceIdFromHash();
    const initialTrace =
      (hashTraceId && state.detailsById[hashTraceId] ? hashTraceId : null) ||
      state.traces.find((t) => t.case_id === "fault-a-retrieval-01")?.trace_id ||
      state.traces[0]?.trace_id;

    if (initialTrace) {
      selectTrace(initialTrace, false);
      if (hashTraceId && state.detailsById[hashTraceId]) {
        const wb = document.getElementById("workbench");
        if (wb) wb.scrollIntoView({ behavior: REDUCED_MOTION ? "auto" : "smooth" });
      }
    }

    window.addEventListener("hashchange", () => {
      const tid = resolveTraceIdFromHash();
      if (tid && state.detailsById[tid]) {
        selectTrace(tid, false);
      }
    });
  } catch (err) {
    console.error("Failed to load recorded traces:", err);
    showLoadError(
      "Trace data failed to load. Reload the page, or view the raw JSONL files in the GitHub repository."
    );
    const detail = document.getElementById("detail-panel");
    if (detail) {
      detail.innerHTML = `<div class="mono" style="color:var(--fail);padding:1.5rem;">Trace data failed to load. Reload, or inspect the raw JSONL in the repository.</div>`;
    }
    const stageTxt = document.getElementById("flow-stage-text");
    if (stageTxt) stageTxt.textContent = "Trace data unavailable.";
    const svgHdr = document.getElementById("svg-trace-header");
    if (svgHdr) svgHdr.textContent = "RECORDED TRACE · unavailable";
    const tbody = document.getElementById("traces-explorer-tbody");
    if (tbody) tbody.innerHTML = `<tr><td colspan="10" class="mono" style="text-align:center;color:var(--fail);">Trace data failed to load.</td></tr>`;
    const foot = document.getElementById("bench-footnote");
    if (foot) foot.textContent = "Run details unavailable.";
  }
}

init();
