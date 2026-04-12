(function registerIntegrationsComponent(globalScope) {
  const DashboardComponents = globalScope.DashboardComponents || (globalScope.DashboardComponents = {});

  function renderValue(value) {
    if (typeof value === "boolean") {
      return value ? "✓" : "✗";
    }
    return globalScope.DashboardUI.escapeHtml(value ?? "-");
  }

  DashboardComponents.integrations = {
    async render(container) {
      const payload = await API.integrations.list();
      const cards = payload.services.map((service) => `
        <article class="integration-card ${service.status}">
          <div class="integration-card-header">
            <div>
              <h3>${globalScope.DashboardUI.escapeHtml(service.name)}</h3>
              <span class="tiny-badge ${service.status === "configured" ? "ok" : service.status === "partial" ? "warn" : "off"}">${globalScope.DashboardUI.escapeHtml(service.status)}</span>
            </div>
            <button type="button" class="text-button" data-test-service="${globalScope.DashboardUI.escapeHtml(service.id)}">테스트</button>
          </div>
          <div class="integration-details">
            ${Object.entries(service.details || {}).map(([key, value]) => `<div class="status-row"><span>${globalScope.DashboardUI.escapeHtml(key)}</span><strong>${renderValue(value)}</strong></div>`).join("")}
          </div>
        </article>
      `).join("");

      container.innerHTML = `
        <section class="page-shell">
          <article class="hero-card">
            <div class="hero-title">
              <div>
                <h2>외부 연동 상태</h2>
                <p class="hero-subtitle">설정 여부와 선택적 연결 테스트 결과를 확인합니다.</p>
              </div>
            </div>
          </article>
          <div class="integration-grid">${cards}</div>
        </section>
      `;

      container.querySelectorAll("[data-test-service]").forEach((button) => {
        button.addEventListener("click", async () => {
          const result = await API.integrations.test(button.dataset.testService);
          globalScope.DashboardUI.showModal(
            `연동 테스트: ${button.dataset.testService}`,
            `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(JSON.stringify(result, null, 2))}</pre>`
          );
        });
      });
    }
  };
})(window);
