(function registerMaterialsComponent(globalScope) {
  const DashboardComponents = globalScope.DashboardComponents || (globalScope.DashboardComponents = {});

  async function renderMaterialsPage(container) {
    const [materials, summary] = await Promise.all([
      API.materials.list(),
      API.materials.summary()
    ]);

    const subjectBlocks = materials.subjects.map((subject) => `
      <details class="subject-accordion" open>
        <summary>${globalScope.DashboardUI.escapeHtml(subject.name)} (${subject.total_count}건)</summary>
        <div class="material-list">
          ${subject.materials.map((material) => `
            <div class="material-row">
              <strong>${globalScope.DashboardUI.escapeHtml(material.filename)}</strong>
              <span>${globalScope.DashboardUI.escapeHtml(material.type)}</span>
              <span>${material.size_bytes}</span>
              <span>${material.downloaded ? "✓다운" : "○다운"}</span>
              <span>${material.extracted ? "✓추출" : "○추출"}</span>
            </div>
          `).join("")}
        </div>
      </details>
    `).join("");

    container.innerHTML = `
      <section class="page-shell">
        <article class="hero-card">
          <div class="hero-title">
            <div>
              <h2>강의자료</h2>
              <p class="hero-subtitle">과목별 자료와 다운로드/추출 상태를 확인합니다.</p>
            </div>
            <span class="badge ok">updated ${globalScope.DashboardUI.escapeHtml(summary.updated_at || "-")}</span>
          </div>
        </article>
        <section class="metrics-grid metrics-grid-four">
          <article class="metric-card"><span class="metric-label">전체</span><div class="metric-value">${materials.overall.total}</div></article>
          <article class="metric-card"><span class="metric-label">다운로드</span><div class="metric-value">${materials.overall.downloaded}</div></article>
          <article class="metric-card"><span class="metric-label">추출</span><div class="metric-value">${materials.overall.extracted}</div></article>
          <article class="metric-card"><span class="metric-label">새 자료</span><div class="metric-value">${summary.new_material_count || 0}</div></article>
        </section>
        <article class="content-card">
          <h3>과목별 자료</h3>
          <div class="accordion-list">${subjectBlocks}</div>
        </article>
      </section>
    `;
  }

  DashboardComponents.materials = {
    async render(container) {
      await renderMaterialsPage(container);
    }
  };
})(window);
