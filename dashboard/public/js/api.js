(function attachDashboardApi(globalScope) {
  async function request(method, path, body) {
    try {
      const response = await fetch(path, {
        method,
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined
      });

      const contentType = response.headers.get("content-type") || "";
      const payload = contentType.includes("application/json")
        ? await response.json()
        : await response.text();

      if (!response.ok) {
        const errorMessage = typeof payload === "object" && payload ? payload.error : `Request failed: ${response.status}`;
        const error = new Error(errorMessage);
        window.dispatchEvent(new CustomEvent("dashboard:api-error", {
          detail: { message: errorMessage, path, method, status: response.status }
        }));
        throw error;
      }

      return payload;
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      if (!error.message.startsWith("Request failed:")) {
        window.dispatchEvent(new CustomEvent("dashboard:api-error", {
          detail: { message: error.message, path, method, status: 0 }
        }));
      }
      throw error;
    }
  }

  const API = {
    get(path) {
      return request("GET", path);
    },
    post(path, body) {
      return request("POST", path, body);
    },
    put(path, body) {
      return request("PUT", path, body);
    },
    del(path) {
      return request("DELETE", path);
    },
    state: {
      get() {
        return API.get("/api/state");
      },
      getSummary() {
        return API.get("/api/state/summary");
      }
    },
    progress: {
      get() {
        return API.get("/api/progress");
      },
      getSubject(subjectId) {
        return API.get(`/api/progress/${encodeURIComponent(subjectId)}`);
      },
      getWeekly(weekNo) {
        return API.get(`/api/progress/weekly/${encodeURIComponent(weekNo)}`);
      },
      timeline(limit = 50) {
        return API.get(`/api/progress/timeline?limit=${encodeURIComponent(limit)}`);
      }
    },
    profile: {
      get() {
        return API.get("/api/profile");
      },
      list() {
        return API.get("/api/profile/list");
      },
      create(body) {
        return API.post("/api/profile", body);
      },
      activate(profileId, body = {}) {
        return API.put(`/api/profile/${encodeURIComponent(profileId)}/activate`, body);
      },
      remove(profileId) {
        return API.del(`/api/profile/${encodeURIComponent(profileId)}`);
      },
      validate(profileId) {
        return API.get(`/api/profile/${encodeURIComponent(profileId)}/validate`);
      },
      drift(profileId) {
        return API.get(`/api/profile/${encodeURIComponent(profileId)}/drift`);
      }
    },
    drift: {
      summary() {
        return API.get("/api/drift/summary");
      },
      apply() {
        return API.post("/api/drift/apply", {});
      }
    },
    data: {
      getLayout() {
        return API.get("/api/data/layout");
      },
      getTerms() {
        return API.get("/api/data/terms");
      },
      migrate(body) {
        return API.post("/api/data/migrate", body);
      },
      rollback(body = {}) {
        return API.post("/api/data/rollback", body);
      },
      setTermKey(body) {
        return API.put("/api/data/term-key", body);
      },
      deleteTerm(termKey) {
        return API.del(`/api/data/terms/${encodeURIComponent(termKey)}`);
      }
    },
    notices: {
      list() {
        return API.get("/api/notices");
      },
      summary() {
        return API.get("/api/notices/summary");
      },
      get(id) {
        return API.get(`/api/notices/${encodeURIComponent(id)}`);
      }
    },
    materials: {
      list() {
        return API.get("/api/materials");
      },
      summary() {
        return API.get("/api/materials/summary");
      }
    },
    system: {
      health() {
        return API.get("/api/health");
      },
      status() {
        return API.get("/api/system/status");
      },
      logs(params = {}) {
        const query = new URLSearchParams();
        if (params.limit != null) query.set("limit", params.limit);
        if (params.type) query.set("type", params.type);
        return API.get(`/api/system/logs${query.toString() ? `?${query.toString()}` : ""}`);
      },
      logFile(filename, params = {}) {
        const query = new URLSearchParams();
        if (params.lines != null) query.set("lines", params.lines);
        if (params.offset != null) query.set("offset", params.offset);
        return API.get(`/api/system/logs/${encodeURIComponent(filename)}${query.toString() ? `?${query.toString()}` : ""}`);
      },
      errors() {
        return API.get("/api/system/errors");
      }
    },
    integrations: {
      list() {
        return API.get("/api/integrations");
      },
      test(serviceId) {
        return API.post(`/api/integrations/${encodeURIComponent(serviceId)}/test`, {});
      }
    }
  };

  globalScope.API = API;
})(window);
