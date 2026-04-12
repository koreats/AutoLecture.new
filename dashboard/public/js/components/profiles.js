(function registerProfilesComponent(globalScope) {
  const DashboardComponents = globalScope.DashboardComponents || (globalScope.DashboardComponents = {});

  function integrationBadges(integrations) {
    return Object.entries(integrations).map(([key, enabled]) => `
      <span class="tiny-badge ${enabled ? "ok" : "off"}">${globalScope.DashboardUI.escapeHtml(key)} ${enabled ? "✓" : "✗"}</span>
    `).join("");
  }

  async function renderProfilesPage(container) {
    const [activeProfile, profileList] = await Promise.all([
      API.profile.get(),
      API.profile.list()
    ]);

    const cards = await Promise.all(profileList.profiles.map(async (profile) => {
      const profileDetail = profile.id === activeProfile.active_profile_id ? activeProfile : null;
      const integrations = profileDetail?.integrations || {};
      const discoveredAt = profileDetail?.discovered?.detected_at || "never";
      return `
        <article class="profile-card ${profile.is_active ? "active" : ""}">
          <div class="profile-card-header">
            <div>
              <h3>${globalScope.DashboardUI.escapeHtml(profile.id)}</h3>
              <p class="muted">학번: ${globalScope.DashboardUI.escapeHtml(profile.student_id || "-")}</p>
            </div>
            <div class="profile-statuses">
              ${profile.is_default ? '<span class="tiny-badge ok">default</span>' : ""}
              ${profile.is_active ? '<span class="tiny-badge ok">active</span>' : '<button type="button" class="text-button" data-activate-profile="' + globalScope.DashboardUI.escapeHtml(profile.id) + '">활성화</button>'}
            </div>
          </div>
          <p>이름: ${globalScope.DashboardUI.escapeHtml(profile.name || "-")}</p>
          <p>과목: ${profileDetail?.identity?.subjects_count ?? "-"}개</p>
          <p>감지: ${globalScope.DashboardUI.escapeHtml(discoveredAt)}</p>
          <div class="tiny-badge-row">${integrationBadges(integrations)}</div>
          <div class="profile-actions">
            <button type="button" class="text-button" data-validate-profile="${globalScope.DashboardUI.escapeHtml(profile.id)}">검증</button>
            <button type="button" class="text-button" data-drift-profile="${globalScope.DashboardUI.escapeHtml(profile.id)}">감지결과</button>
            ${profile.is_default || profile.is_active ? "" : `<button type=\"button\" class=\"text-button danger\" data-delete-profile=\"${globalScope.DashboardUI.escapeHtml(profile.id)}\">삭제</button>`}
          </div>
        </article>
      `;
    }));

    container.innerHTML = `
      <section class="page-shell">
        <article class="hero-card">
          <div class="hero-title">
            <div>
              <h2>프로필 관리</h2>
              <p class="hero-subtitle">활성 프로필 상태를 확인하고 새 프로필을 생성하거나 전환합니다.</p>
            </div>
            <button type="button" class="primary-button" id="toggle-profile-form">+ 새 프로필</button>
          </div>
        </article>

        <article class="content-card">
          <div class="section-header">
            <h3>활성 프로필</h3>
            <span class="muted">${globalScope.DashboardUI.escapeHtml(activeProfile.active_profile_id)}</span>
          </div>
          <div class="status-list compact-list">
            <div class="status-row"><span>이름</span><strong>${globalScope.DashboardUI.escapeHtml(activeProfile.identity.name || "-")}</strong></div>
            <div class="status-row"><span>학번</span><strong>${globalScope.DashboardUI.escapeHtml(activeProfile.identity.student_id || "-")}</strong></div>
            <div class="status-row"><span>생년</span><strong>${globalScope.DashboardUI.escapeHtml(activeProfile.identity.birth_date_masked || "-")}</strong></div>
            <div class="status-row"><span>검증</span><strong>${activeProfile.validation.valid ? "정상" : "오류 있음"}</strong></div>
          </div>
        </article>

        <article class="content-card" id="profile-form-card" hidden>
          <h3>새 프로필 생성</h3>
          <form id="profile-create-form" class="dashboard-form">
            <label>프로필 ID<input name="profile_id" required></label>
            <label>학번<input name="student_id" required></label>
            <label>생년월일<input name="birth_date" required maxlength="8"></label>
            <label>이름<input name="name" required></label>
            <label class="checkbox-label"><input type="checkbox" name="activate"> 생성 후 활성화</label>
            <div class="form-actions">
              <button type="submit" class="primary-button">생성</button>
            </div>
          </form>
        </article>

        <article class="content-card">
          <h3>프로필 목록</h3>
          <div class="profile-grid">${cards.join("")}</div>
        </article>
      </section>
    `;

    const formCard = container.querySelector("#profile-form-card");
    const form = container.querySelector("#profile-create-form");
    container.querySelector("#toggle-profile-form")?.addEventListener("click", () => {
      formCard.hidden = !formCard.hidden;
    });

    form?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const formData = new FormData(form);
      await API.profile.create({
        profile_id: formData.get("profile_id"),
        student_id: formData.get("student_id"),
        birth_date: formData.get("birth_date"),
        name: formData.get("name"),
        activate: formData.get("activate") === "on"
      });
      await renderProfilesPage(container);
    });

    container.querySelectorAll("[data-activate-profile]").forEach((button) => {
      button.addEventListener("click", async () => {
        await API.profile.activate(button.dataset.activateProfile);
        await renderProfilesPage(container);
      });
    });

    container.querySelectorAll("[data-delete-profile]").forEach((button) => {
      button.addEventListener("click", async () => {
        const profileId = button.dataset.deleteProfile;
        if (!globalScope.confirm(`Delete profile ${profileId}?`)) {
          return;
        }
        await API.profile.remove(profileId);
        await renderProfilesPage(container);
      });
    });

    container.querySelectorAll("[data-validate-profile]").forEach((button) => {
      button.addEventListener("click", async () => {
        const result = await API.profile.validate(button.dataset.validateProfile);
        globalScope.DashboardUI.showModal(
          `프로필 검증: ${button.dataset.validateProfile}`,
          `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(JSON.stringify(result, null, 2))}</pre>`
        );
      });
    });

    container.querySelectorAll("[data-drift-profile]").forEach((button) => {
      button.addEventListener("click", async () => {
        const result = await API.profile.drift(button.dataset.driftProfile);
        globalScope.DashboardUI.showModal(
          `드리프트: ${button.dataset.driftProfile}`,
          `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(JSON.stringify(result, null, 2))}</pre>`
        );
      });
    });

    const pendingAction = globalScope.DashboardUI.pendingProfileAction;
    if (pendingAction?.type === "drift") {
      globalScope.DashboardUI.pendingProfileAction = null;
      const result = await API.profile.drift(pendingAction.profileId || activeProfile.active_profile_id);
      globalScope.DashboardUI.showModal(
        `드리프트: ${pendingAction.profileId || activeProfile.active_profile_id}`,
        `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(JSON.stringify(result, null, 2))}</pre>`
      );
    }
  }

  DashboardComponents.profiles = {
    async render(container) {
      await renderProfilesPage(container);
    }
  };
})(window);
