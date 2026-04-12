(function registerNoticesComponent(globalScope) {
  const DashboardComponents = globalScope.DashboardComponents || (globalScope.DashboardComponents = {});

  async function loadAndRender(container, state = {}) {
    const query = new URLSearchParams({
      page: String(state.page || 1),
      limit: String(state.limit || 20)
    });
    if (state.subject) query.set("subject", state.subject);
    if (state.type) query.set("type", state.type);
    if (state.search) query.set("search", state.search);

    const [summary, list] = await Promise.all([
      API.notices.summary(),
      API.get(`/api/notices?${query.toString()}`)
    ]);

    const importantCards = [...summary.exam_notices, ...summary.assignment_notices].slice(0, 6).map((notice) => `
      <article class="notice-card important" data-notice-id="${globalScope.DashboardUI.escapeHtml(notice.id)}">
        <strong>${globalScope.DashboardUI.escapeHtml(notice.title)}</strong>
        <span class="muted">${globalScope.DashboardUI.escapeHtml(notice.subject)} · ${globalScope.DashboardUI.escapeHtml(notice.date || "-")}</span>
        <p>${globalScope.DashboardUI.escapeHtml(notice.summary || "")}</p>
      </article>
    `).join("");

    const noticeRows = list.notices.map((notice) => `
      <article class="notice-card" data-notice-id="${globalScope.DashboardUI.escapeHtml(notice.id)}">
        <div class="notice-head"><strong>${globalScope.DashboardUI.escapeHtml(notice.title)}</strong><span>${globalScope.DashboardUI.escapeHtml(notice.type)}</span></div>
        <div class="muted">${globalScope.DashboardUI.escapeHtml(notice.subject)} · ${globalScope.DashboardUI.escapeHtml(notice.date || "-")} · ${globalScope.DashboardUI.escapeHtml(notice.author || "-")}</div>
        <p>${globalScope.DashboardUI.escapeHtml(notice.summary || "")}</p>
      </article>
    `).join("");

    container.innerHTML = `
      <section class="page-shell two-column-layout">
        <article class="content-card sidebar-panel">
          <h3>필터</h3>
          <form id="notice-filter-form" class="dashboard-form compact-form">
            <label>검색<input name="search" value="${globalScope.DashboardUI.escapeHtml(state.search || "")}"></label>
            <label>유형
              <select name="type">
                <option value="">전체</option>
                <option value="exam" ${state.type === "exam" ? "selected" : ""}>시험</option>
                <option value="assignment" ${state.type === "assignment" ? "selected" : ""}>과제</option>
                <option value="participation" ${state.type === "participation" ? "selected" : ""}>참여</option>
                <option value="general" ${state.type === "general" ? "selected" : ""}>일반</option>
              </select>
            </label>
            <div class="form-actions"><button type="submit" class="primary-button">적용</button></div>
          </form>
        </article>
        <div class="page-shell">
          <article class="content-card">
            <div class="section-header"><h3>중요 공지</h3><span class="muted">총 ${summary.total}건 / 중요 ${summary.high_importance_count}건</span></div>
            <div class="notice-grid">${importantCards || '<p class="muted">중요 공지가 없습니다.</p>'}</div>
          </article>
          <article class="content-card">
            <div class="section-header"><h3>전체 공지</h3><span class="muted">${list.pagination.total}건</span></div>
            <div class="notice-list">${noticeRows}</div>
          </article>
        </div>
      </section>
    `;

    container.querySelector("#notice-filter-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const formData = new FormData(event.currentTarget);
      await loadAndRender(container, {
        page: 1,
        limit: state.limit || 20,
        search: formData.get("search"),
        type: formData.get("type")
      });
    });

    container.querySelectorAll("[data-notice-id]").forEach((node) => {
      node.addEventListener("click", async () => {
        const detail = await API.notices.get(node.dataset.noticeId);
        globalScope.DashboardUI.showModal(
          detail.title,
          `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(JSON.stringify(detail, null, 2))}</pre>`
        );
      });
    });
  }

  DashboardComponents.notices = {
    async render(container) {
      await loadAndRender(container, { page: 1, limit: 20 });
    }
  };
})(window);
