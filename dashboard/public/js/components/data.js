(function registerDataComponent(globalScope) {
  const DashboardComponents = globalScope.DashboardComponents || (globalScope.DashboardComponents = {});

  async function renderDataPage(container) {
    const [layout, terms] = await Promise.all([API.data.getLayout(), API.data.getTerms()]);
    const termOptions = terms.terms.map((term) => `<option value="${globalScope.DashboardUI.escapeHtml(term.term_key)}">${globalScope.DashboardUI.escapeHtml(term.term_key)}</option>`).join("");
    const needsManualTerm = !layout.current_term || layout.current_term === "current";

    container.innerHTML = `
      <section class="page-shell">
        <article class="hero-card">
          <div class="hero-title">
            <div>
              <h2>데이터 관리</h2>
              <p class="hero-subtitle">현재 레이아웃과 데이터 규모를 확인하고 nested 전환 계획을 미리 검토합니다.</p>
            </div>
            <span class="badge ok">${globalScope.DashboardUI.escapeHtml(layout.data_layout.toUpperCase())}</span>
          </div>
        </article>

        <article class="content-card">
          <h3>현재 레이아웃</h3>
          <div class="status-list compact-list">
            <div class="status-row"><span>프로필</span><strong>${globalScope.DashboardUI.escapeHtml(layout.active_profile_id)}</strong></div>
            <div class="status-row"><span>레이아웃</span><strong>${globalScope.DashboardUI.escapeHtml(layout.data_layout)}</strong></div>
            <div class="status-row"><span>데이터 경로</span><strong>${globalScope.DashboardUI.escapeHtml(layout.data_root)}</strong></div>
            <div class="status-row"><span>현재 학기</span><strong>${globalScope.DashboardUI.escapeHtml(layout.current_term)}</strong></div>
          </div>
        </article>

        <section class="metrics-grid metrics-grid-four">
          <article class="metric-card"><span class="metric-label">완료 강의</span><div class="metric-value">${layout.data_stats.total_completed}</div></article>
          <article class="metric-card"><span class="metric-label">공지</span><div class="metric-value">${layout.data_stats.notices_count}</div></article>
          <article class="metric-card"><span class="metric-label">자료</span><div class="metric-value">${layout.data_stats.materials_count}</div></article>
          <article class="metric-card"><span class="metric-label">전체 크기</span><div class="metric-value">${layout.data_stats.total_data_size_mb} MB</div></article>
        </section>

        <article class="content-card">
          <h3>레이아웃 전환</h3>
          <form id="migration-form" class="dashboard-form">
            <label>학기 키<input name="term_key_manual" value="${globalScope.DashboardUI.escapeHtml(layout.current_term || "")}" placeholder="2025-2"></label>
            <label>학기<select name="term_key">${termOptions || `<option value="${globalScope.DashboardUI.escapeHtml(layout.current_term)}">${globalScope.DashboardUI.escapeHtml(layout.current_term)}</option>`}</select></label>
            <label class="checkbox-label"><input type="checkbox" name="backup" checked> 백업 생성</label>
            <div class="form-actions">
              <button type="button" class="text-button" id="save-term-key">학기 키 저장</button>
              <button type="button" class="text-button" id="preview-migration">미리보기 (Dry Run)</button>
              <button type="button" class="primary-button" id="execute-migration" ${layout.can_migrate_to_nested ? "" : "disabled"}>마이그레이션 실행</button>
              <button type="button" class="text-button" id="execute-rollback" ${layout.can_rollback_to_flat ? "" : "disabled"}>롤백</button>
            </div>
          </form>
          <div id="migration-result" class="migration-result muted">${needsManualTerm ? "학기 키가 감지되지 않아 수동 입력이 필요합니다." : "아직 실행 계획이 없습니다."}</div>
        </article>

        <article class="content-card">
          <h3>학기 데이터</h3>
          <div class="terms-list">
            ${terms.terms.map((term) => `
              <div class="status-row">
                <span>${globalScope.DashboardUI.escapeHtml(term.term_key)}${term.is_current ? " (현재)" : ""}</span>
                <strong>${term.data_size_mb} MB · ${term.completed_count} 강의</strong>
              </div>
            `).join("")}
          </div>
        </article>
      </section>
    `;

    const form = container.querySelector("#migration-form");
    const resultNode = container.querySelector("#migration-result");
    const getPayload = (dryRun) => {
      const formData = new FormData(form);
      return {
        target_layout: "nested",
        term_key: formData.get("term_key_manual") || formData.get("term_key"),
        backup: formData.get("backup") === "on",
        dry_run: dryRun
      };
    };

    container.querySelector("#save-term-key")?.addEventListener("click", async () => {
      const formData = new FormData(form);
      const termKey = formData.get("term_key_manual") || formData.get("term_key");
      const result = await API.data.setTermKey({
        term_key: termKey,
        label: `${termKey}`
      });
      resultNode.innerHTML = `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(JSON.stringify(result, null, 2))}</pre>`;
      await renderDataPage(container);
    });

    container.querySelector("#preview-migration")?.addEventListener("click", async () => {
      const result = await API.data.migrate(getPayload(true));
      resultNode.innerHTML = `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(JSON.stringify(result, null, 2))}</pre>`;
    });

    container.querySelector("#execute-migration")?.addEventListener("click", async () => {
      if (!globalScope.confirm("Run nested migration now?")) {
        return;
      }
      const result = await API.data.migrate(getPayload(false));
      resultNode.innerHTML = `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(JSON.stringify(result, null, 2))}</pre>`;
      await renderDataPage(container);
    });

    container.querySelector("#execute-rollback")?.addEventListener("click", async () => {
      if (!globalScope.confirm("Rollback to flat layout?")) {
        return;
      }
      const result = await API.data.rollback({ dry_run: false });
      resultNode.innerHTML = `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(JSON.stringify(result, null, 2))}</pre>`;
      await renderDataPage(container);
    });
  }

  DashboardComponents.data = {
    async render(container) {
      await renderDataPage(container);
    }
  };
})(window);
