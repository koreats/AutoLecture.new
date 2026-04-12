(function registerOverviewComponent(globalScope) {
  const DashboardComponents = globalScope.DashboardComponents || (globalScope.DashboardComponents = {});

  function renderWeekCells(subject) {
    return Object.entries(subject.weeks).map(([weekNo, week]) => {
      const cells = week.lectures.map((lecture) => {
        const marker = lecture.completed ? "■" : "□";
        const title = lecture.title || `${lecture.lecture_no}강`;
        const completedAt = lecture.completed_at ? ` · ${lecture.completed_at}` : "";
        return `<span class="week-cell ${lecture.completed ? "done" : "pending"}" title="${globalScope.DashboardUI.escapeHtml(`${title}${completedAt}`)}">${marker}</span>`;
      }).join("");
      return `<div class="week-row"><span class="week-label">W${weekNo}</span><div class="week-track">${cells}</div></div>`;
    }).join("");
  }

  function renderTimelineRows(timeline) {
    return timeline.map((entry) => `
      <div class="timeline-row">
        <span class="timeline-time">${globalScope.DashboardUI.escapeHtml(entry.completed_at || "-")}</span>
        <span class="timeline-main">${globalScope.DashboardUI.escapeHtml(`${entry.subject_name} W${entry.week}-${entry.lecture_no}강`)}</span>
        <span class="timeline-sub">${globalScope.DashboardUI.escapeHtml(entry.lecture_title || "-")}</span>
        <span class="timeline-score">${globalScope.DashboardUI.escapeHtml(entry.final_percent ?? "-")}${entry.final_percent != null ? "%" : ""}</span>
      </div>
    `).join("");
  }

  function bindSubjectCards(container, subjects) {
    container.querySelectorAll("[data-subject-id]").forEach((element) => {
      element.addEventListener("click", async () => {
        const subjectId = element.dataset.subjectId;
        const subject = subjects.find((item) => item.id === subjectId) || await API.progress.getSubject(subjectId);
        const weekDetails = Object.entries(subject.weeks).map(([weekNo, week]) => `
          <article class="detail-week-card">
            <h4>Week ${weekNo}</h4>
            <ul class="detail-lecture-list">
              ${week.lectures.map((lecture) => `
                <li>
                  <strong>${lecture.lecture_no}강</strong>
                  <span>${globalScope.DashboardUI.escapeHtml(lecture.title || "미완료")}</span>
                  <span>${lecture.completed ? "완료" : "미완료"}</span>
                </li>
              `).join("")}
            </ul>
          </article>
        `).join("");

        globalScope.DashboardUI.showModal(
          `${subject.name} 상세 진도`,
          `<div class="detail-grid">${weekDetails}</div>`
        );
      });
    });
  }

  async function bindDriftBanner(container) {
    const summary = await API.drift.summary();
    if (!summary.has_drift) {
      return;
    }

    const banner = document.createElement("article");
    banner.className = "content-card drift-banner";
    banner.innerHTML = `
      <div class="section-header">
        <div>
          <h3>⚠️ 설정 드리프트 감지: ${summary.drift_count}건</h3>
          <p class="muted">승인 필요 ${summary.requires_review_count}건 · 정보 ${summary.info_only_count}건</p>
        </div>
        <div class="form-actions">
          <button type="button" class="text-button" id="drift-open-details">상세 보기</button>
          <button type="button" class="primary-button" id="drift-apply-info">자동 적용 가능 항목 적용</button>
        </div>
      </div>
    `;
    container.querySelector(".hero-card")?.insertAdjacentElement("afterend", banner);

    banner.querySelector("#drift-open-details")?.addEventListener("click", () => {
      globalScope.DashboardUI.pendingProfileAction = { type: "drift", profileId: "default" };
      globalScope.DashboardUI.navigate?.("profiles");
    });

    banner.querySelector("#drift-apply-info")?.addEventListener("click", async () => {
      const result = await API.drift.apply();
      globalScope.DashboardUI.showModal(
        "드리프트 자동 적용 결과",
        `<pre class="code-block">${globalScope.DashboardUI.escapeHtml(JSON.stringify(result, null, 2))}</pre>`
      );
      banner.remove();
      await bindDriftBanner(container);
    });
  }

  DashboardComponents.overview = {
    async render(container) {
      const [progress, timeline, state] = await Promise.all([
        API.progress.get(),
        API.progress.timeline(20),
        API.state.get()
      ]);

      const subjectCards = progress.subjects.map((subject) => `
        <article class="subject-progress-card clickable-card" data-subject-id="${globalScope.DashboardUI.escapeHtml(subject.id)}">
          <div class="subject-progress-header">
            <strong>${globalScope.DashboardUI.escapeHtml(subject.name)}</strong>
            <span>${globalScope.DashboardUI.formatPercent(subject.completion_rate)}</span>
          </div>
          <div class="progress-bar large"><div class="progress-fill" style="width:${Math.min(100, subject.completion_rate * 100)}%"></div></div>
          <div class="progress-meta compact">
            <span>${subject.total_completed} / ${subject.total_expected}</span>
            <span>${globalScope.DashboardUI.formatDurationMs(subject.total_elapsed_ms)}</span>
          </div>
          <div class="weeks-matrix">${renderWeekCells(subject)}</div>
        </article>
      `).join("");

      container.innerHTML = `
        <section class="page-shell">
          <article class="hero-card">
            <div class="hero-title">
              <div>
                <h2>학습 현황</h2>
                <p class="hero-subtitle">주차별 강의 완료 상태와 최근 이력을 한 화면에서 확인합니다.</p>
              </div>
              <span class="badge ${globalScope.DashboardUI.statusClass(state.status)}">Week ${progress.current_week} / ${progress.total_weeks}</span>
            </div>
          </article>

          <section class="metrics-grid metrics-grid-four">
            <article class="metric-card">
              <span class="metric-label">전체 진도</span>
              <div class="metric-value">${globalScope.DashboardUI.formatPercent(progress.overall.completion_rate)}</div>
            </article>
            <article class="metric-card">
              <span class="metric-label">이번 주</span>
              <div class="metric-value">${globalScope.DashboardUI.formatPercent(progress.overall.current_week_rate)}</div>
            </article>
            <article class="metric-card">
              <span class="metric-label">완료 강의</span>
              <div class="metric-value">${progress.overall.total_completed} / ${progress.overall.total_expected}</div>
            </article>
            <article class="metric-card">
              <span class="metric-label">총 시간</span>
              <div class="metric-value">${globalScope.DashboardUI.formatDurationMs(progress.overall.total_elapsed_ms)}</div>
            </article>
          </section>

          <article class="content-card">
            <div class="section-header">
              <h3>과목별 진도</h3>
              <span class="muted">카드를 클릭하면 주차별 상세를 봅니다.</span>
            </div>
            <div class="subject-grid">${subjectCards}</div>
          </article>

          <article class="content-card">
            <div class="section-header">
              <h3>최근 완료</h3>
              <span class="muted">최근 ${timeline.timeline.length}건</span>
            </div>
            <div class="timeline-list">${renderTimelineRows(timeline.timeline)}</div>
          </article>
        </section>
      `;

      bindSubjectCards(container, progress.subjects);
      bindDriftBanner(container).catch(() => {});
    }
  };
})(window);
