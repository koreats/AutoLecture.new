(function registerSystemComponent(globalScope) {
  const DashboardComponents = globalScope.DashboardComponents || (globalScope.DashboardComponents = {});

  let refreshTimer = null;

  function updateStatusCards(container, status) {
    container.querySelector("[data-system-orchestrator-status]")?.replaceChildren(document.createTextNode(String(status.orchestrator.status)));
    container.querySelector("[data-system-current-week]")?.replaceChildren(document.createTextNode(String(status.orchestrator.current_week)));
    container.querySelector("[data-system-last-run]")?.replaceChildren(document.createTextNode(String(status.orchestrator.last_run || "-")));
    container.querySelector("[data-system-last-error]")?.replaceChildren(document.createTextNode(String(status.orchestrator.last_error || "없음")));
    container.querySelector("[data-system-uptime]")?.replaceChildren(document.createTextNode(`${status.server.uptime_seconds}s`));
    container.querySelector("[data-system-memory]")?.replaceChildren(document.createTextNode(`${status.server.memory_mb} MB`));
    container.querySelector("[data-system-pid]")?.replaceChildren(document.createTextNode(String(status.server.pid)));
    container.querySelector("[data-system-port]")?.replaceChildren(document.createTextNode(String(status.server.port)));
    container.querySelector("[data-system-layout]")?.replaceChildren(document.createTextNode(String(status.data.data_layout)));
  }

  async function renderSystemPage(container, state = { logType: "", selectedLog: null, offset: 0 }) {
    const [status, logs, errors] = await Promise.all([
      API.system.status(),
      API.system.logs({ limit: 20, type: state.logType || undefined }),
      API.system.errors()
    ]);

    const selectedLog = state.selectedLog
      ? await API.system.logFile(state.selectedLog, { lines: 100, offset: state.offset || 0 })
      : null;

    container.innerHTML = `
      <section class="page-shell">
        <article class="hero-card">
          <div class="hero-title">
            <div>
              <h2>시스템</h2>
              <p class="hero-subtitle">오케스트레이터 상태, 로그, 에러를 모니터링합니다.</p>
            </div>
          </div>
        </article>

        <article class="content-card">
          <h3>오케스트레이터</h3>
          <div class="status-list compact-list">
            <div class="status-row"><span>상태</span><strong data-system-orchestrator-status>${globalScope.DashboardUI.escapeHtml(status.orchestrator.status)}</strong></div>
            <div class="status-row"><span>현재 주차</span><strong data-system-current-week>${globalScope.DashboardUI.escapeHtml(status.orchestrator.current_week)}</strong></div>
            <div class="status-row"><span>마지막 실행</span><strong data-system-last-run>${globalScope.DashboardUI.escapeHtml(status.orchestrator.last_run || "-")}</strong></div>
            <div class="status-row"><span>마지막 에러</span><strong data-system-last-error>${globalScope.DashboardUI.escapeHtml(status.orchestrator.last_error || "없음")}</strong></div>
          </div>
        </article>

        <article class="content-card">
          <h3>서버</h3>
          <div class="status-list compact-list">
            <div class="status-row"><span>가동시간</span><strong data-system-uptime>${status.server.uptime_seconds}s</strong></div>
            <div class="status-row"><span>메모리</span><strong data-system-memory>${status.server.memory_mb} MB</strong></div>
            <div class="status-row"><span>PID</span><strong data-system-pid>${status.server.pid}</strong></div>
            <div class="status-row"><span>포트</span><strong data-system-port>${status.server.port}</strong></div>
            <div class="status-row"><span>레이아웃</span><strong data-system-layout>${globalScope.DashboardUI.escapeHtml(status.data.data_layout)}</strong></div>
          </div>
        </article>

        <article class="content-card">
          <div class="section-header">
            <h3>최근 로그</h3>
            <select id="system-log-filter">
              <option value="">전체</option>
              <option value="navigation" ${state.logType === "navigation" ? "selected" : ""}>navigation</option>
              <option value="auth" ${state.logType === "auth" ? "selected" : ""}>auth</option>
              <option value="notion" ${state.logType === "notion" ? "selected" : ""}>notion</option>
              <option value="orchestrator" ${state.logType === "orchestrator" ? "selected" : ""}>orchestrator</option>
            </select>
          </div>
          <div class="system-log-layout">
            <div class="system-log-list">
              ${logs.logs.map((log) => `<button type="button" class="system-log-item" data-log-file="${globalScope.DashboardUI.escapeHtml(log.filename)}">${globalScope.DashboardUI.escapeHtml(log.filename)} <span>${log.size_bytes}B</span></button>`).join("")}
            </div>
            <div class="system-log-viewer">
              ${selectedLog ? `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(selectedLog.lines.join("\n"))}</pre><div class="form-actions"><button type="button" class="text-button" id="system-log-more">더 보기</button></div>` : '<p class="muted">로그 파일을 선택하면 내용이 표시됩니다.</p>'}
            </div>
          </div>
        </article>

        <article class="content-card">
          <h3>최근 에러</h3>
          <div class="error-list">${errors.errors.length ? errors.errors.map((entry) => `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(JSON.stringify(entry, null, 2))}</pre>`).join("") : '<p class="muted">최근 에러 없음</p>'}</div>
        </article>
      </section>
    `;

    container.querySelector("#system-log-filter")?.addEventListener("change", async (event) => {
      await renderSystemPage(container, { logType: event.target.value, selectedLog: null, offset: 0 });
    });

    container.querySelectorAll("[data-log-file]").forEach((button) => {
      button.addEventListener("click", async () => {
        await renderSystemPage(container, { logType: state.logType, selectedLog: button.dataset.logFile, offset: 0 });
      });
    });

    container.querySelector("#system-log-more")?.addEventListener("click", async () => {
      await renderSystemPage(container, { logType: state.logType, selectedLog: state.selectedLog, offset: (state.offset || 0) + 100 });
    });
  }

  DashboardComponents.system = {
    async render(container) {
      await renderSystemPage(container, { logType: "", selectedLog: null, offset: 0 });
      refreshTimer = setInterval(() => {
        API.system.status()
          .then((status) => updateStatusCards(container, status))
          .catch((error) => {
            console.error("System polling failed:", error);
          });
      }, 30000);
    },
    destroy() {
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
    }
  };
})(window);
