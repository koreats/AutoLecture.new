(function bootstrapDashboard(globalScope) {
  const contentRoot = document.getElementById("content");
  const sidebar = document.getElementById("sidebar");
  const sidebarItems = Array.from(document.querySelectorAll("#sidebar li[data-page]"));
  const sidebarToggle = document.getElementById("sidebar-toggle");
  const toastRoot = document.getElementById("toast-root");

  let currentPage = null;

  document.body.classList.add("loading");

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function formatPercent(value) {
    const numeric = Number(value) || 0;
    return `${(numeric * 100).toFixed(1)}%`;
  }

  function formatDurationMs(value) {
    const numeric = Number(value) || 0;
    const totalMinutes = Math.round(numeric / 60000);
    const hours = totalMinutes / 60;
    return `${hours.toFixed(1)}h`;
  }

  function statusClass(status) {
    const normalized = String(status || "idle").toLowerCase();
    if (["playing", "retrying"].includes(normalized)) {
      return normalized;
    }
    if (["failed", "error"].includes(normalized)) {
      return "failed";
    }
    return "idle";
  }

  function ensureModalRoot() {
    let modalRoot = document.getElementById("app-modal-root");
    if (!modalRoot) {
      modalRoot = document.createElement("div");
      modalRoot.id = "app-modal-root";
      document.body.appendChild(modalRoot);
    }
    return modalRoot;
  }

  function closeModal() {
    const modalRoot = document.getElementById("app-modal-root");
    if (modalRoot) {
      modalRoot.innerHTML = "";
    }
  }

  function showLoading() {
    document.body.classList.add("loading");
  }

  function hideLoading() {
    document.body.classList.remove("loading");
  }

  function showToast(message, options = {}) {
    if (!toastRoot) {
      return;
    }
    const toast = document.createElement("div");
    toast.className = `toast ${options.type || "info"}`;
    toast.textContent = String(message || "알림");
    toastRoot.appendChild(toast);
    const duration = Number(options.duration || 3200);
    setTimeout(() => {
      toast.remove();
    }, duration);
  }

  function showModal(title, bodyHtml) {
    const modalRoot = ensureModalRoot();
    modalRoot.innerHTML = `
      <div class="modal-backdrop" data-close-modal="true">
        <div class="modal-panel" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
          <div class="modal-header">
            <h3>${escapeHtml(title)}</h3>
            <button type="button" class="modal-close" data-close-modal="true">×</button>
          </div>
          <div class="modal-body">${bodyHtml}</div>
        </div>
      </div>
    `;
  }

  document.body.addEventListener("click", (event) => {
    if (event.target.matches("[data-close-modal='true']")) {
      closeModal();
    }
  });

  function renderPlaceholderPage(title, description, extra = "") {
    return `
      <section class="page-shell">
        <article class="hero-card">
          <div class="hero-title">
            <div>
              <h2>${escapeHtml(title)}</h2>
              <p class="hero-subtitle">${escapeHtml(description)}</p>
            </div>
            <span class="badge ok">Phase D2</span>
          </div>
        </article>
        <article class="content-card">
          <h3>준비 상태</h3>
          <p class="muted">이 섹션은 대시보드 확장 과정에 맞춰 점진적으로 채워집니다.</p>
          ${extra}
        </article>
      </section>
    `;
  }

  const DashboardComponents = globalScope.DashboardComponents || {};

  const pages = {
    overview: DashboardComponents.overview,
    profiles: DashboardComponents.profiles,
    data: DashboardComponents.data,
    notices: DashboardComponents.notices,
    materials: DashboardComponents.materials,
    integrations: DashboardComponents.integrations,
    system: DashboardComponents.system
  };

  function setActiveNav(pageName) {
    sidebarItems.forEach((item) => {
      item.classList.toggle("active", item.dataset.page === pageName);
    });
  }

  async function navigate(pageName) {
    const nextPageName = pages[pageName] ? pageName : "overview";
    if (currentPage?.destroy) {
      currentPage.destroy();
    }
    setActiveNav(nextPageName);
    showLoading();
    contentRoot.innerHTML = "<div class=\"page-shell\"><article class=\"content-card\"><p class=\"muted\">Loading...</p></article></div>";

    try {
      const page = pages[nextPageName];
      if (page.init) {
        await page.init();
      }
      await page.render(contentRoot, { navigate });
      currentPage = page;
      globalScope.location.hash = nextPageName;
      sidebar.classList.remove("open");
      hideLoading();
    } catch (error) {
      hideLoading();
      showToast(error.message || "페이지를 불러오지 못했습니다.", { type: "error" });
      contentRoot.innerHTML = `
        <section class="page-shell">
          <article class="content-card">
            <h3>페이지 로드 실패</h3>
            <p class="muted">${escapeHtml(error.message || "알 수 없는 오류")}</p>
          </article>
        </section>
      `;
    }
  }

  sidebarItems.forEach((item) => {
    item.addEventListener("click", () => {
      navigate(item.dataset.page);
    });
  });

  sidebarToggle?.addEventListener("click", () => {
    sidebar.classList.toggle("open");
  });

  globalScope.addEventListener("hashchange", () => {
    navigate(globalScope.location.hash.replace(/^#/, "") || "overview");
  });

  globalScope.DashboardUI = {
    closeModal,
    escapeHtml,
    formatDurationMs,
    formatPercent,
    hideLoading,
    pendingProfileAction: null,
    renderPlaceholderPage,
    showLoading,
    showModal,
    showToast,
    statusClass
  };

  globalScope.DashboardUI.navigate = navigate;

  globalScope.addEventListener("unhandledrejection", (event) => {
    console.error("Unhandled:", event.reason);
    showToast(event.reason?.message || "네트워크 또는 비동기 오류가 발생했습니다.", { type: "error" });
  });

  globalScope.addEventListener("dashboard:api-error", (event) => {
    showToast(event.detail?.message || "API 요청이 실패했습니다.", { type: "error" });
  });

  navigate(globalScope.location.hash.replace(/^#/, "") || "overview");
})(window);
