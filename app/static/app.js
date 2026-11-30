"use strict";

const $ = (selector, root = document) => root.querySelector(selector);

const ui = {
  drillId: $("#drill-id"),
  phasePill: $("#phase-pill"),
  phaseText: $("#phase-text"),
  extensionToggle: $("#extension-toggle"),
  extensionText: $("#extension-text"),
  connection: $("#connection-state"),
  startTeardown: $("#start-teardown"),
  resetDrill: $("#reset-drill"),
  listDelay: $("#list-delay"),
  listJobs: $("#list-jobs"),
  pendingLists: $("#pending-lists"),
  gatePhase: $("#gate-phase"),
  gateConfigmaps: $("#gate-configmaps"),
  gateJobs: $("#gate-jobs"),
  gateExtension: $("#gate-extension"),
  namespaceState: $("#namespace-state"),
  attemptDelete: $("#attempt-delete"),
  blockerList: $("#blocker-list"),
  resourceTotal: $("#resource-total"),
  cmCount: $("#cm-count"),
  jobCount: $("#job-count"),
  cmList: $("#cm-list"),
  jobList: $("#job-list"),
  lastObservation: $("#last-observation"),
  admissionForm: $("#admission-form"),
  admissionResult: $("#admission-result"),
  cmEditorRoot: $("#cm-editor-root"),
  jobBuilderForm: $("#job-builder-form"),
  jobBuilderConfigmap: $("#job-builder-configmap"),
  jobBuilderKeys: $("#job-builder-keys"),
  jobPreviewBtn: $("#job-preview-btn"),
  jobPreviewBox: $("#job-preview-box"),
  jobConfirmBtn: $("#job-confirm-btn"),
  jobBuilderResult: $("#job-builder-result"),
  eventLog: $("#event-log"),
  toasts: $("#toast-region"),
};

const PHASE_LABELS = {
  Active: "运行中",
  Terminating: "清退中",
  Deleted: "已删除",
};

const FRESHNESS_LABELS = {
  none: "尚无确认",
  valid: "确认有效",
  stale: "确认已失效（状态已变化）",
  api_offline: "确认已失效（接口离线）",
  drill_changed: "确认已失效（演练已重置）",
};

const state = {
  snapshot: null,
  pendingLists: new Map(),
  pollTimer: null,
  seq: 0,
  extensionBusy: false,
  // Last reviewed env preview for the volume-job builder.  It is the exact
  // payload sent back at confirm time; any drift on selected keys invalidates
  // it server-side.
  envPreview: null,
  // Signatures of what the ConfigMap editor / key picker last rendered, so
  // the 2s poll re-renders only on structural change and never wipes text the
  // operator is currently typing.
  cmEditorSig: "",
  keyPickerSig: "",
};

/* -------------------------------------------------------------------------
 * Transport
 * ---------------------------------------------------------------------- */

function setConnection(ok) {
  ui.connection.textContent = ok ? "已连接" : "服务不可达";
  ui.connection.className = "conn " + (ok ? "conn-ok" : "conn-bad");
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    method: options.method || "GET",
    headers: options.body ? { "Content-Type": "application/json" } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
    cache: "no-store",
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch (err) {
    payload = null;
  }
  if (!res.ok) {
    const error = new Error(
      (payload && (payload.message || payload.reason)) || `HTTP ${res.status}`
    );
    error.status = res.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

function toast(message, kind = "") {
  const el = document.createElement("div");
  el.className = "toast" + (kind ? ` toast-${kind}` : "");
  el.textContent = message;
  ui.toasts.appendChild(el);
  setTimeout(() => el.remove(), 5200);
}

/* -------------------------------------------------------------------------
 * Rendering
 * ---------------------------------------------------------------------- */

function render(snapshot) {
  state.snapshot = snapshot;
  renderHeader(snapshot);
  renderGate(snapshot);
  renderBlockers(snapshot);
  renderResources(snapshot);
  renderObservation(snapshot);
  renderEvents(snapshot.events);
  renderControls(snapshot);
  renderConfigMapEditor(snapshot);
  renderJobBuilder(snapshot);
}

function renderHeader(snapshot) {
  const phase = snapshot.namespace.phase;
  ui.phasePill.dataset.phase = phase;
  ui.phaseText.textContent = PHASE_LABELS[phase] || phase;
  ui.drillId.textContent = `演练 ${snapshot.drill_id}`;
  const online = snapshot.extension.online;
  ui.extensionToggle.dataset.online = String(online);
  ui.extensionToggle.setAttribute("aria-pressed", String(online));
  ui.extensionText.textContent = online ? "扩展接口：在线" : "扩展接口：离线";
}

function setGateRow(el, status, value) {
  el.classList.remove("ok", "bad", "wait");
  el.classList.add(status);
  const icon = $(".gate-icon", el);
  icon.textContent = status === "ok" ? "✓" : status === "bad" ? "✕" : "…";
  $(".gate-value", el).textContent = value;
}

function renderGate(snapshot) {
  const phase = snapshot.namespace.phase;
  const confirmation = snapshot.jobs_confirmation;

  if (phase === "Deleted") {
    setGateRow(ui.gatePhase, "ok", "已完成");
  } else if (phase === "Terminating") {
    setGateRow(ui.gatePhase, "ok", "已开始");
  } else {
    setGateRow(ui.gatePhase, "wait", "未开始");
  }

  const cmTotal = snapshot.counts.configmaps;
  setGateRow(ui.gateConfigmaps, cmTotal === 0 ? "ok" : "bad", `${cmTotal} 个剩余`);

  if (!snapshot.extension.online) {
    setGateRow(ui.gateJobs, "wait", "接口离线，无法核验");
  } else if (snapshot.counts.jobs > 0) {
    setGateRow(ui.gateJobs, "bad", `${snapshot.counts.jobs} 个剩余`);
  } else if (confirmation.confirmed) {
    setGateRow(ui.gateJobs, "ok", "可信空列表");
  } else {
    setGateRow(ui.gateJobs, "wait", FRESHNESS_LABELS[confirmation.freshness] || "未确认");
  }

  setGateRow(
    ui.gateExtension,
    snapshot.extension.online ? "ok" : "bad",
    snapshot.extension.online ? "在线" : "离线"
  );

  const ns = snapshot.namespace;
  ui.namespaceState.className = "namespace-state";
  if (phase === "Deleted") {
    ui.namespaceState.classList.add("state-deleted");
    ui.namespaceState.textContent = `命名空间 ${ns.name} 已删除，清退完成。`;
  } else if (phase === "Terminating") {
    ui.namespaceState.classList.add("state-terminating");
    ui.namespaceState.textContent = snapshot.ready_to_delete
      ? `命名空间 ${ns.name} 已满足删除条件（两类资源均已确认清空），等待控制器删除。`
      : `命名空间 ${ns.name} 处于 Terminating，删除被阻塞（见阻塞原因）。`;
  } else {
    ui.namespaceState.textContent = `命名空间 ${ns.name} 仍在运行，尚未开始清退。`;
  }

  ui.attemptDelete.disabled = phase === "Deleted" || snapshot.ready_to_delete;
  ui.attemptDelete.textContent =
    phase === "Deleted"
      ? "命名空间已删除"
      : snapshot.ready_to_delete
      ? "正在等待控制器删除命名空间"
      : "尝试删除命名空间（应被阻塞）";
}

function renderBlockers(snapshot) {
  ui.blockerList.textContent = "";
  const reasons = snapshot.blocking_reasons;
  if (!reasons.length) {
    const li = document.createElement("li");
    li.className = "blocker blocker-empty";
    li.textContent =
      snapshot.namespace.phase === "Deleted"
        ? "清退完成，无阻塞。"
        : "无阻塞原因。";
    ui.blockerList.appendChild(li);
    return;
  }
  for (const reason of reasons) {
    const li = document.createElement("li");
    li.className = `blocker blocker-${reason.level}`;
    li.dataset.code = reason.code;
    li.textContent = reason.text;
    ui.blockerList.appendChild(li);
  }
}

function renderResources(snapshot) {
  const cmTotal = snapshot.counts.configmaps;
  const jobTotal = snapshot.counts.jobs;
  ui.resourceTotal.textContent = `${cmTotal + jobTotal} 个剩余`;
  ui.cmCount.textContent = String(cmTotal);
  ui.jobCount.textContent = String(jobTotal);

  ui.cmList.textContent = "";
  if (!snapshot.configmaps.length) {
    ui.cmList.appendChild(emptyHint("ConfigMap 已清空"));
  } else {
    for (const cm of snapshot.configmaps) {
      const li = document.createElement("li");
      li.className = "item";
      const top = document.createElement("div");
      top.className = "item-top";
      const name = document.createElement("span");
      name.className = "item-name";
      name.textContent = cm.name;
      top.appendChild(name);
      li.appendChild(top);
      const meta = document.createElement("div");
      meta.className = "item-meta";
      meta.textContent = `键：${cm.keys.join(", ") || "（无）"}`;
      li.appendChild(meta);
      ui.cmList.appendChild(li);
    }
  }

  ui.jobList.textContent = "";
  if (!snapshot.jobs.length) {
    ui.jobList.appendChild(
      emptyHint(
        snapshot.jobs_confirmation.confirmed
          ? "作业已清空（已由可信回包确认）"
          : "作业已清空（尚未重新列举确认）"
      )
    );
  } else {
    for (const job of snapshot.jobs) {
      ui.jobList.appendChild(renderJob(job, snapshot));
    }
  }
}

function renderJob(job, snapshot) {
  const li = document.createElement("li");
  li.className = "item";
  li.dataset.job = job.name;

  const top = document.createElement("div");
  top.className = "item-top";
  const name = document.createElement("span");
  name.className = "item-name";
  name.textContent = job.name;
  const status = document.createElement("span");
  status.className = `item-status status-${job.status}`;
  status.textContent = job.status_label;
  top.append(name, status);
  li.appendChild(top);

  const meta = document.createElement("div");
  meta.className = "item-meta";
  meta.textContent = job.image;
  li.appendChild(meta);

  if (job.finalizers.length) {
    const fin = document.createElement("div");
    fin.className = "finalizer-list";
    for (const f of job.finalizers) {
      const chip = document.createElement("span");
      chip.className = "finalizer";
      chip.textContent = f;
      fin.appendChild(chip);
    }
    li.appendChild(fin);
  }

  if (job.env) {
    li.appendChild(renderEnvSnapshot(job));
  }

  if (job.volume_cleanup_required) {
    const actions = document.createElement("div");
    actions.className = "item-actions";
    if (job.volume_cleanup_reported) {
      const done = document.createElement("span");
      done.className = "cleanup-done";
      done.textContent = "✓ 已报告卷清理完成";
      actions.appendChild(done);
    } else {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-mini";
      btn.textContent = "报告卷清理完成";
      btn.addEventListener("click", () => reportVolumeCleanup(job.name, btn));
      actions.appendChild(btn);
    }
    li.appendChild(actions);
  }
  return li;
}

function emptyHint(text) {
  const li = document.createElement("li");
  li.className = "empty-hint";
  li.textContent = text;
  return li;
}

function renderEnvSnapshot(job) {
  const box = document.createElement("div");
  box.className = "env-snapshot";
  const title = document.createElement("div");
  title.className = "env-snapshot-title";
  title.textContent = `实际采用的环境变量（创建时快照 · 源 ConfigMap：${job.env_configmap}）`;
  box.appendChild(title);
  const list = document.createElement("dl");
  list.className = "env-list";
  for (const key of Object.keys(job.env).sort()) {
    const dt = document.createElement("dt");
    dt.textContent = key;
    const dd = document.createElement("dd");
    dd.textContent = job.env[key];
    list.append(dt, dd);
  }
  box.appendChild(list);
  const note = document.createElement("p");
  note.className = "env-snapshot-note";
  note.textContent = "快照独立保存：之后编辑或删除源 ConfigMap，本作业仍可查到这些原值。";
  box.appendChild(note);
  return box;
}

/* -------------------------------------------------------------------------
 * ConfigMap key editor
 * ---------------------------------------------------------------------- */

function cmEditorSignature(snapshot) {
  return JSON.stringify(
    (snapshot.configmaps || []).map((cm) => [cm.name, cm.keys])
  );
}

function renderConfigMapEditor(snapshot) {
  const sig = cmEditorSignature(snapshot);
  // Rebuild only when ConfigMaps or their key sets change; polling must not
  // wipe an in-progress edit in the text inputs.
  if (sig === state.cmEditorSig) return;
  state.cmEditorSig = sig;

  ui.cmEditorRoot.textContent = "";
  if (!snapshot.configmaps.length) {
    const p = document.createElement("p");
    p.className = "empty-hint";
    p.textContent = "ConfigMap 已全部删除（清退中）。已建作业卡片仍保留其快照原值。";
    ui.cmEditorRoot.appendChild(p);
    return;
  }

  for (const cm of snapshot.configmaps) {
    const card = document.createElement("article");
    card.className = "cm-edit-card";
    card.dataset.configmap = cm.name;
    const head = document.createElement("header");
    const h = document.createElement("h3");
    h.textContent = cm.name;
    head.appendChild(h);
    card.appendChild(head);

    const rows = document.createElement("div");
    rows.className = "cm-rows";
    for (const key of cm.keys) {
      rows.appendChild(buildConfigMapRow(cm.name, key, cm.data[key]));
    }
    if (!cm.keys.length) {
      const empty = document.createElement("p");
      empty.className = "empty-hint";
      empty.textContent = "该 ConfigMap 暂无键。";
      rows.appendChild(empty);
    }
    card.appendChild(rows);

    const addForm = document.createElement("form");
    addForm.className = "cm-add-form";
    addForm.dataset.configmap = cm.name;
    const keyInput = document.createElement("input");
    keyInput.name = "key";
    keyInput.placeholder = "新键名";
    keyInput.maxLength = 253;
    const valInput = document.createElement("input");
    valInput.name = "value";
    valInput.placeholder = "键值";
    const addBtn = document.createElement("button");
    addBtn.type = "submit";
    addBtn.className = "btn-mini";
    addBtn.textContent = "新增/更新键";
    addForm.append(keyInput, valInput, addBtn);
    addForm.addEventListener("submit", (event) => addConfigMapKey(event, cm.name));
    card.appendChild(addForm);

    ui.cmEditorRoot.appendChild(card);
  }
}

function buildConfigMapRow(configmap, key, value) {
  const row = document.createElement("div");
  row.className = "cm-row";
  row.dataset.key = key;

  const name = document.createElement("span");
  name.className = "cm-key";
  name.textContent = key;

  const input = document.createElement("input");
  input.type = "text";
  input.className = "cm-value";
  input.value = value;
  input.dataset.original = value;

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn-mini";
  saveBtn.textContent = "保存";
  saveBtn.addEventListener("click", () =>
    saveConfigMapKey(configmap, key, input, saveBtn)
  );

  const delBtn = document.createElement("button");
  delBtn.type = "button";
  delBtn.className = "btn-mini btn-danger-mini";
  delBtn.textContent = "删除键";
  delBtn.addEventListener("click", () => deleteConfigMapKey(configmap, key, delBtn));

  row.append(name, input, saveBtn, delBtn);
  return row;
}

async function saveConfigMapKey(configmap, key, input, button) {
  const value = input.value;
  if (value === input.dataset.original) {
    toast("键值未变化", "");
    return;
  }
  button.disabled = true;
  try {
    const snapshot = await api(
      `/api/configmaps/${encodeURIComponent(configmap)}/keys`,
      { method: "POST", body: { key, value } }
    );
    render(snapshot);
    toast(`已保存 ${configmap}/${key} 的新值`, "ok");
  } catch (err) {
    button.disabled = false;
    toast(`保存失败：${err.message}`, "err");
  }
}

async function deleteConfigMapKey(configmap, key, button) {
  button.disabled = true;
  try {
    const snapshot = await api(
      `/api/configmaps/${encodeURIComponent(configmap)}/keys/delete`,
      { method: "POST", body: { key } }
    );
    render(snapshot);
    toast(`已删除 ${configmap}/${key}；已建作业仍保留快照原值`, "ok");
  } catch (err) {
    button.disabled = false;
    toast(`删除失败：${err.message}`, "err");
  }
}

async function addConfigMapKey(event, configmap) {
  event.preventDefault();
  const form = event.currentTarget;
  const key = form.elements.key.value.trim();
  const value = form.elements.value.value;
  if (!key) {
    toast("请输入新键名", "err");
    return;
  }
  try {
    const snapshot = await api(
      `/api/configmaps/${encodeURIComponent(configmap)}/keys`,
      { method: "POST", body: { key, value } }
    );
    render(snapshot);
    toast(`已写入 ${configmap}/${key}`, "ok");
  } catch (err) {
    toast(`写入失败：${err.message}`, "err");
  }
}

/* -------------------------------------------------------------------------
 * Volume-job builder: pick ConfigMap + keys, preview, confirm
 * ---------------------------------------------------------------------- */

function keyPickerSignature(snapshot) {
  const cmName = ui.jobBuilderConfigmap.value;
  const cm = (snapshot.configmaps || []).find((item) => item.name === cmName);
  return JSON.stringify({ cmName, keys: cm ? cm.keys : [] });
}

function renderJobBuilder(snapshot) {
  const configmaps = snapshot.configmaps || [];
  const previousCm = ui.jobBuilderConfigmap.value;
  const options = configmaps.map((cm) => cm.name);
  const rendered = [...ui.jobBuilderConfigmap.options].map((o) => o.value);
  if (JSON.stringify(options) !== JSON.stringify(rendered)) {
    ui.jobBuilderConfigmap.textContent = "";
    for (const name of options) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      ui.jobBuilderConfigmap.appendChild(opt);
    }
  }
  if (options.includes(previousCm)) {
    ui.jobBuilderConfigmap.value = previousCm;
  } else if (previousCm) {
    // The selected ConfigMap disappeared (e.g. teardown deleted it).
    invalidatePreview("所选 ConfigMap 已删除，请重新核对。");
  }

  const sig = keyPickerSignature(snapshot);
  if (sig !== state.keyPickerSig) {
    state.keyPickerSig = sig;
    renderKeyPicker(snapshot);
  }

  // A preview is only usable while every selected key still exists and the
  // previewed ConfigMap is still around.
  if (state.envPreview) {
    const cm = configmaps.find((item) => item.name === state.envPreview.configmap);
    const stillValid =
      cm &&
      state.envPreview.keys.every(
        (key) => Object.prototype.hasOwnProperty.call(cm.data, key)
      );
    if (!stillValid) {
      invalidatePreview("预览中的键已删除，请重新核对后再预览。");
    }
  }
}

function renderKeyPicker(snapshot) {
  const cmName = ui.jobBuilderConfigmap.value;
  const cm = (snapshot.configmaps || []).find((item) => item.name === cmName);
  const previous = new Set(
    [...ui.jobBuilderKeys.querySelectorAll("input:checked")].map((i) => i.value)
  );
  ui.jobBuilderKeys.textContent = "";
  if (!cm) {
    const p = document.createElement("p");
    p.className = "empty-hint";
    p.textContent = "没有可选的 ConfigMap。";
    ui.jobBuilderKeys.appendChild(p);
    ui.jobConfirmBtn.disabled = true;
    return;
  }
  if (!cm.keys.length) {
    const p = document.createElement("p");
    p.className = "empty-hint";
    p.textContent = "该 ConfigMap 暂无键。";
    ui.jobBuilderKeys.appendChild(p);
    ui.jobConfirmBtn.disabled = true;
    return;
  }
  for (const key of cm.keys) {
    const label = document.createElement("label");
    label.className = "key-option";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.name = "keys";
    checkbox.value = key;
    checkbox.checked = previous.has(key);
    checkbox.addEventListener("change", () => invalidatePreview("选择的键已变化，请重新预览。"));
    const text = document.createElement("span");
    text.textContent = key;
    label.append(checkbox, text);
    ui.jobBuilderKeys.appendChild(label);
  }
  ui.jobConfirmBtn.disabled = !state.envPreview;
}

function invalidatePreview(message) {
  if (state.envPreview) {
    state.envPreview = null;
    ui.jobConfirmBtn.disabled = true;
    renderPreviewBox(null, message);
  }
}

function selectedKeys() {
  return [...ui.jobBuilderKeys.querySelectorAll("input:checked")].map((i) => i.value);
}

function renderPreviewBox(preview, notice) {
  ui.jobPreviewBox.textContent = "";
  if (!preview) {
    const p = document.createElement("p");
    p.className = "empty-hint";
    p.textContent = notice || "尚未预览：选择 ConfigMap 和键后先预览，确认取值无误再启动。";
    ui.jobPreviewBox.appendChild(p);
    return;
  }
  const head = document.createElement("div");
  head.className = "preview-head";
  const b = document.createElement("b");
  b.textContent = `预览取值（ConfigMap：${preview.configmap}）`;
  const time = document.createElement("span");
  time.className = "muted mono";
  time.textContent = fmtTime(preview.previewed_at);
  head.append(b, time);
  ui.jobPreviewBox.appendChild(head);

  const list = document.createElement("dl");
  list.className = "env-list";
  for (const key of preview.keys) {
    const dt = document.createElement("dt");
    dt.textContent = key;
    const dd = document.createElement("dd");
    dd.textContent = preview.values[key];
    list.append(dt, dd);
  }
  ui.jobPreviewBox.appendChild(list);
  if (notice) {
    const p = document.createElement("p");
    p.className = "preview-notice";
    p.textContent = notice;
    ui.jobPreviewBox.appendChild(p);
  }
}

async function previewJobEnv() {
  const configmap = ui.jobBuilderConfigmap.value;
  const keys = selectedKeys();
  ui.jobBuilderResult.textContent = "";
  if (!configmap) {
    toast("没有可选的 ConfigMap", "err");
    return;
  }
  if (!keys.length) {
    toast("请至少选择一个键", "err");
    return;
  }
  ui.jobPreviewBtn.disabled = true;
  try {
    const preview = await api("/api/jobs/preview-env", {
      method: "POST",
      body: { configmap, keys },
    });
    state.envPreview = preview;
    renderPreviewBox(preview);
    ui.jobConfirmBtn.disabled = false;
    toast("预览成功：请核对取值后再确认启动", "ok");
  } catch (err) {
    state.envPreview = null;
    ui.jobConfirmBtn.disabled = true;
    renderPreviewBox(null, `预览失败：${err.message}`);
    toast(`预览失败：${err.message}`, "err");
  } finally {
    ui.jobPreviewBtn.disabled = false;
  }
}

async function confirmVolumeJob(event) {
  event.preventDefault();
  const preview = state.envPreview;
  if (!preview) {
    toast("请先预览实际取值", "err");
    return;
  }
  const form = ui.jobBuilderForm;
  const body = {
    name: form.elements.name.value,
    configmap: preview.configmap,
    keys: preview.keys,
    preview: preview.values,
  };
  ui.jobConfirmBtn.disabled = true;
  ui.jobBuilderResult.className = "admission-result";
  ui.jobBuilderResult.textContent = "提交中…";
  try {
    const snapshot = await api("/api/jobs/volume", { method: "POST", body });
    render(snapshot);
    state.envPreview = null;
    renderPreviewBox(null, "作业已创建。可在作业卡片查看它实际采用的键值快照。");
    ui.jobBuilderResult.classList.add("ok");
    ui.jobBuilderResult.textContent = `已创建带卷作业 ${body.name}，实际取值见作业卡片。`;
    toast(`作业 ${body.name} 已按预览值创建`, "ok");
  } catch (err) {
    state.envPreview = null;
    ui.jobConfirmBtn.disabled = true;
    renderPreviewBox(
      null,
      `未创建作业：${err.message}。请重新核对并重新预览。`
    );
    ui.jobBuilderResult.classList.add("err");
    ui.jobBuilderResult.textContent = `拒绝：${err.message}`;
    toast(`未创建作业：${err.message}`, "err");
    await refresh();
  }
}

/* -------------------------------------------------------------------------
 * Observation rendering
 * ---------------------------------------------------------------------- */

function renderObservation(snapshot) {
  const obs = snapshot.last_observation;
  ui.lastObservation.textContent = "";
  if (!obs) {
    const p = document.createElement("p");
    p.className = "empty-hint";
    p.textContent = "尚未列举。离线前发起的列举回包不能作为清空依据。";
    ui.lastObservation.appendChild(p);
    return;
  }
  const rows = [
    ["请求", `延迟 ${obs.delay_ms} ms · ${fmtTime(obs.started_at)}`],
    ["回包", `${obs.item_count} 项 · ${fmtTime(obs.completed_at)}`],
    ["generation", `${obs.start_generation} → ${obs.end_generation}`],
  ];
  for (const [label, value] of rows) {
    const row = document.createElement("div");
    row.className = "row";
    const b = document.createElement("b");
    b.textContent = label;
    const span = document.createElement("span");
    span.textContent = value;
    row.append(b, span);
    ui.lastObservation.appendChild(row);
  }
  const verdict = document.createElement("div");
  verdict.className = "row";
  const b = document.createElement("b");
  b.textContent = "判定";
  const badge = document.createElement("span");
  badge.className = "badge " + (obs.trusted ? "badge-trusted" : "badge-untrusted");
  badge.textContent = obs.trusted ? "可信" : "不可信";
  verdict.append(b, badge);
  ui.lastObservation.appendChild(verdict);

  if (!obs.trusted && obs.stale_reasons.length) {
    const ul = document.createElement("ul");
    ul.className = "stale-reasons";
    for (const reason of obs.stale_reasons) {
      const item = document.createElement("li");
      item.textContent = reason;
      ul.appendChild(item);
    }
    ui.lastObservation.appendChild(ul);
  }
}

function renderEvents(events) {
  ui.eventLog.textContent = "";
  for (const ev of [...events].reverse()) {
    const li = document.createElement("li");
    li.className = `event level-${ev.level}`;
    const time = document.createElement("time");
    time.textContent = fmtTime(ev.ts);
    const actor = document.createElement("span");
    actor.className = "actor";
    actor.textContent = ev.actor;
    const msg = document.createElement("span");
    msg.textContent = ev.message;
    li.append(time, actor, msg);
    ui.eventLog.appendChild(li);
  }
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString("zh-CN", { hour12: false });
}

function renderControls(snapshot) {
  const phase = snapshot.namespace.phase;
  ui.startTeardown.disabled = phase !== "Active";
  ui.extensionToggle.disabled = state.extensionBusy;
  ui.listJobs.disabled = false;
}

/* -------------------------------------------------------------------------
 * Pending list tracking
 * ---------------------------------------------------------------------- */

function addPendingList(delayMs) {
  const id = `list-${++state.seq}`;
  const el = document.createElement("div");
  el.className = "pending-chip";
  el.dataset.listId = id;
  const spinner = document.createElement("span");
  spinner.className = "spinner";
  const label = document.createElement("span");
  label.textContent = `作业列举进行中（延迟 ${delayMs} ms）…`;
  el.append(spinner, label);
  ui.pendingLists.appendChild(el);
  state.pendingLists.set(id, el);
  return id;
}

function resolvePendingList(id, text, kind) {
  const el = state.pendingLists.get(id);
  if (!el) return;
  state.pendingLists.delete(id);
  el.classList.add("done");
  const spinner = $(".spinner", el);
  if (spinner) spinner.remove();
  el.lastElementChild.textContent = text;
  if (kind === "err") {
    const mark = document.createElement("span");
    mark.textContent = "✕";
    mark.style.color = "var(--danger)";
    el.prepend(mark);
  }
  setTimeout(() => el.remove(), 6000);
}

/* -------------------------------------------------------------------------
 * Actions
 * ---------------------------------------------------------------------- */

async function refresh() {
  try {
    const snapshot = await api("/api/state");
    setConnection(true);
    render(snapshot);
    return snapshot;
  } catch (err) {
    setConnection(false);
    return null;
  }
}

async function startTeardown() {
  ui.startTeardown.disabled = true;
  try {
    const snapshot = await api("/api/teardown", { method: "POST" });
    render(snapshot);
    toast("已开始清退：ConfigMap 清理，作业等待扩展接口处理", "ok");
  } catch (err) {
    toast(err.message, "err");
    await refresh();
  }
}

async function resetDrill() {
  try {
    const snapshot = await api("/api/reset", { method: "POST" });
    render(snapshot);
    toast("演练已重置", "ok");
  } catch (err) {
    toast(err.message, "err");
  }
}

async function toggleExtension() {
  const current = state.snapshot ? state.snapshot.extension.online : true;
  const next = !current;
  state.extensionBusy = true;
  ui.extensionToggle.disabled = true;
  try {
    const snapshot = await api("/api/extension", {
      method: "POST",
      body: { online: next },
    });
    render(snapshot);
    toast(next ? "扩展接口已恢复在线" : "扩展接口已离线：作业转待核", next ? "ok" : "err");
  } catch (err) {
    toast(err.message, "err");
  } finally {
    state.extensionBusy = false;
    ui.extensionToggle.disabled = false;
  }
}

async function listJobs() {
  const delayMs = Number(ui.listDelay.value) || 0;
  const pendingId = addPendingList(delayMs);
  try {
    const result = await api("/api/jobs/list", {
      method: "POST",
      body: { delay_ms: delayMs },
    });
    const obs = result.observation;
    if (obs.trusted) {
      resolvePendingList(pendingId, `回包可信：${obs.item_count} 项`, "ok");
    } else {
      resolvePendingList(
        pendingId,
        `回包不可信：${obs.stale_reasons.join("；")}`,
        "err"
      );
      toast("该列举回包不可信，不能作为作业清空依据", "err");
    }
  } catch (err) {
    resolvePendingList(pendingId, `列举失败：${err.message}`, "err");
    toast(`列举失败：${err.message}`, "err");
  }
  await refresh();
}

async function reportVolumeCleanup(jobName, button) {
  button.disabled = true;
  try {
    const snapshot = await api(
      `/api/jobs/${encodeURIComponent(jobName)}/volume-cleanup`,
      { method: "POST" }
    );
    render(snapshot);
    toast(
      snapshot.extension.online
        ? `已报告 ${jobName} 卷清理完成，终结器已移除`
        : `已报告 ${jobName} 卷清理完成；等接口恢复后移除终结器`,
      "ok"
    );
  } catch (err) {
    button.disabled = false;
    toast(err.message, "err");
  }
}

async function attemptDelete() {
  const snapshot = state.snapshot;
  if (!snapshot) return;
  ui.attemptDelete.disabled = true;
  try {
    const next = await api("/api/namespace/delete", { method: "POST" });
    render(next);
    toast("两类资源均已确认清空，命名空间已删除", "ok");
  } catch (err) {
    const reasons =
      (err.payload && err.payload.blocking_reasons) ||
      (snapshot.blocking_reasons || []);
    toast(
      reasons.length
        ? `命名空间删除被阻塞：${reasons.map((r) => r.text).join("；")}`
        : `删除被拒绝：${err.message}`,
      "err"
    );
    await refresh();
  }
}

async function submitAdmission(event) {
  event.preventDefault();
  const form = new FormData(ui.admissionForm);
  const body = {
    kind: form.get("kind"),
    name: form.get("name"),
    finalizer: form.get("finalizer") === "on",
  };
  ui.admissionResult.className = "admission-result";
  ui.admissionResult.textContent = "提交中…";
  try {
    const snapshot = await api("/api/resources", { method: "POST", body });
    render(snapshot);
    ui.admissionResult.classList.add("ok");
    ui.admissionResult.textContent = `已创建 ${body.kind}/${body.name}`;
  } catch (err) {
    ui.admissionResult.classList.add("err");
    ui.admissionResult.textContent = `拒绝：${err.message}`;
    await refresh();
  }
}

/* -------------------------------------------------------------------------
 * Wiring
 * ---------------------------------------------------------------------- */

ui.startTeardown.addEventListener("click", startTeardown);
ui.resetDrill.addEventListener("click", resetDrill);
ui.extensionToggle.addEventListener("click", toggleExtension);
ui.listJobs.addEventListener("click", listJobs);
ui.attemptDelete.addEventListener("click", attemptDelete);
ui.admissionForm.addEventListener("submit", submitAdmission);
ui.jobPreviewBtn.addEventListener("click", previewJobEnv);
ui.jobBuilderForm.addEventListener("submit", confirmVolumeJob);
ui.jobBuilderConfigmap.addEventListener("change", () =>
  invalidatePreview("已切换 ConfigMap，请重新预览。")
);

refresh();
state.pollTimer = setInterval(refresh, 2000);
