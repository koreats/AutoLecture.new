class AuthCoordinator {
  constructor() {
    this._refreshing = false;
    this._waiters = [];
    this._lastRefreshAt = null;
  }

  startRefresh() {
    if (this._refreshing) {
      return false;
    }

    this._refreshing = true;
    return true;
  }

  completeRefresh() {
    this._refreshing = false;
    this._lastRefreshAt = new Date().toISOString();

    const waiters = this._waiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ refreshedAt: this._lastRefreshAt });
    }

    return {
      refreshedAt: this._lastRefreshAt,
      resolvedWaiters: waiters.length
    };
  }

  failRefresh(error) {
    this._refreshing = false;
    const refreshError = error || new Error("Auth refresh failed");

    const waiters = this._waiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(refreshError);
    }

    return refreshError;
  }

  waitForAuth(timeoutMs = 120000) {
    if (!this._refreshing) {
      return Promise.resolve({
        refreshedAt: this._lastRefreshAt,
        waited: false
      });
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (value) => resolve({ ...value, waited: true }),
        reject,
        timer: null
      };

      waiter.timer = setTimeout(() => {
        const index = this._waiters.indexOf(waiter);
        if (index !== -1) {
          this._waiters.splice(index, 1);
        }

        reject(new Error(`Auth refresh wait timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this._waiters.push(waiter);
    });
  }

  getStatus() {
    return {
      refreshing: this._refreshing,
      waitersCount: this._waiters.length,
      lastRefreshAt: this._lastRefreshAt
    };
  }
}

module.exports = new AuthCoordinator();
