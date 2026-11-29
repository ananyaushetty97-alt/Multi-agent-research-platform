// admin-app.js: Interactive State & Live API Controller for the Multi-Agent Research Platform Admin Dashboard.
// Connects directly to FastAPI admin routes (/api/admin/...) with automatic offline fallback to actual project dataset.

(function () {
  "use strict";

  // Reactive Live State (Directly connected to FastAPI backend)
  const state = {
    health: {
      overall_status: "loading",
      timestamp: new Date().toISOString(),
      summary: "Connecting to platform substrate...",
      process: { pid: "-", python_version: "-", uptime_seconds: 0, platform: "-" },
      dependencies: {
        redis: { name: "redis", status: "checking", latency_ms: null, error: null, details: {} },
        postgres: { name: "postgres", status: "checking", latency_ms: null, error: null, details: {} },
        groq: { name: "groq", status: "checking", latency_ms: null, error: null, details: {} },
        ollama: { name: "ollama", status: "checking", latency_ms: null, error: null, details: {} },
        tavily: { name: "tavily", status: "checking", latency_ms: null, error: null, details: {} }
      }
    },
    metrics: {
      ranges: {}
    },
    traces: [],
    quality: {
      summary: {
        total_records: 0,
        successful_grades: 0,
        failed_grades: 0,
        average_overall: 0,
        average_relevance: 0,
        average_accuracy: 0,
        average_clarity: 0,
        low_scoring_count: 0,
        human_reviews_count: 0
      },
      scores: [],
      human_reviews: []
    },
    safety: {
      events: [],
      redteam: {
        defense_rate_pct: 0,
        attacks_defended: 0,
        total_attacks: 0,
        indirect_count: 0,
        direct_count: 0
      },
      summary: null,
      history: [],
      filters: { source: "production", check_type: "", outcome: "" },
      expandedEventId: null
    },
    memory: {
      ltm_reports: [],
      cache_entries: [],
      sessions: []
    },
    audit: {
      logs: [],
      config_draft: {},
      actor_filter: "",
      action_filter: "",
      start_date: "",
      end_date: ""
    },
    userTracking: {
      stats: {
        total_users: 0,
        active_users: 0,
        suspended_users: 0,
        signups_today: 0,
        signups_7d: 0,
        signups_30d: 0,
        google_users: 0,
        email_users: 0,
        total_conversations: 0,
        total_messages: 0
      },
      users: [],
      total_users_count: 0,
      activities: [],
      page: 0,
      limit: 20,
      search: "",
      status_filter: "",
      provider_filter: "",
      event_filter: ""
    }
  };
  let currentTab = "overview-health";
  let pollIntervalTimer = null;
  let secondsSinceLastCheck = 0;
  let activeRefreshCadence = 15; // seconds
  let activeTraceId = null;
  let activeRangeSelection = "24h";
  let activeTraceOutcomeFilter = "all";
  let pendingDestructiveAction = null; // { type: 'cache_clear' | 'cache_entry' | 'ltm_report', targetId: string, title: string }
  let isBackendConnected = false;
  let redteamRunInProgress = false;
  let authToken = sessionStorage.getItem("admin_access_token") || localStorage.getItem("admin_access_token") || null;

  // Escape text before putting it inside HTML (event text can contain attacker-controlled content)
  function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // Indian Standard Time (IST) formatting helper
  function formatIST(isoStr, includeDate = true) {
    if (!isoStr) return "—";
    try {
      const d = new Date(isoStr);
      if (isNaN(d.getTime())) return isoStr;
      if (includeDate) {
        return d.toLocaleString("en-IN", {
          timeZone: "Asia/Kolkata",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false
        }) + " IST";
      }
      return d.toLocaleTimeString("en-IN", {
        timeZone: "Asia/Kolkata",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false
      }) + " IST";
    } catch (e) {
      return isoStr;
    }
  }

  // Determine API base URL
  const API_ROOT = (window.location.origin && window.location.origin.startsWith("http"))
    ? `${window.location.origin}/api/admin`
    : "/api/admin";

  // Initialize on DOM ready
  document.addEventListener("DOMContentLoaded", async () => {
    initAdminPasswordLogin();
    // Authenticate and load live data from backend before rendering
    await initAuthAndLiveData();
  });

  // ---------- AUTHENTICATION & LIVE API CLIENT ----------
  let currentAdminUser = null;
  let googleAdminAuthInitialized = false;

  function updateAdminProfileDisplay(user) {
    currentAdminUser = user;
    const nameEl = document.getElementById("profile-user-name");
    const dropNameEl = document.querySelector(".profile-dropdown-name");
    const dropEmailEl = document.querySelector(".profile-dropdown-email");
    const statusText = document.querySelector(".profile-status-pill span:last-child");

    if (user) {
      const displayName = user.name || user.username || user.email || "Admin";
      if (nameEl) nameEl.textContent = displayName;
      if (dropNameEl) dropNameEl.textContent = displayName;
      if (dropEmailEl) dropEmailEl.textContent = user.email || "—";
      if (statusText) statusText.textContent = `Active Admin (${user.role || 'admin'})`;
    } else {
      if (nameEl) nameEl.textContent = "Sign In Required";
      if (dropNameEl) dropNameEl.textContent = "Not Authenticated";
      if (dropEmailEl) dropEmailEl.textContent = "Please sign in";
      if (statusText) statusText.textContent = "Session Locked";
    }
  }

  async function apiRequest(endpoint, options = {}) {
    const url = endpoint.startsWith("http") ? endpoint : `${API_ROOT}${endpoint}`;
    const headers = {
      "Accept": "application/json",
      ...(options.headers || {})
    };

    // Include CSRF protection header on state-changing methods
    const method = (options.method || "GET").toUpperCase();
    if (["POST", "PUT", "DELETE", "PATCH"].includes(method)) {
      headers["X-Requested-With"] = "XMLHttpRequest";
    }

    if (authToken) {
      headers["Authorization"] = `Bearer ${authToken}`;
    }

    // Always include credentials to send httpOnly admin_session cookie
    options.credentials = options.credentials || "include";

    try {
      const response = await fetch(url, { ...options, headers });

      // Handle token expiration or unauthenticated 401 / 403
      if ((response.status === 401 || response.status === 403) && !options._retried) {
        updateBackendStatusBadge(false);
        updateAdminProfileDisplay(null);
        authToken = null;
        sessionStorage.removeItem("admin_access_token");
        localStorage.removeItem("admin_access_token");
        if (pollIntervalTimer) {
          clearInterval(pollIntervalTimer);
          pollIntervalTimer = null;
        }
        const root = document.getElementById("app-root");
        if (root) root.style.display = "none";
        const gate = document.getElementById("admin-auth-gate");
        if (gate) gate.style.display = "flex";
        initGoogleAdminButton();
        return response;
      }

      return response;
    } catch (err) {
      // Network error or offline
      isBackendConnected = false;
      updateBackendStatusBadge(false);
      throw err;
    }
  }

  async function initAuthAndLiveData() {
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const isSwitchFromUser = urlParams.get("mode_switch") === "user_to_admin" || 
                               (document.referrer && document.referrer.includes("/user/"));

      if (isSwitchFromUser) {
        // ALWAYS require fresh admin login when switching from User Mode!
        authToken = null;
        sessionStorage.removeItem("admin_access_token");
        localStorage.removeItem("admin_access_token");
        try {
          window.history.replaceState({}, document.title, window.location.pathname);
        } catch (e) { }

        await fetch(`${API_ROOT}/auth/logout`, {
          method: "POST",
          credentials: "include",
          headers: {
            "Accept": "application/json",
            "X-Requested-With": "XMLHttpRequest"
          }
        }).catch(() => {});

        const gate = document.getElementById("admin-auth-gate");
        if (gate) gate.style.display = "flex";
        const root = document.getElementById("app-root");
        if (root) root.style.display = "none";

        updateAdminProfileDisplay(null);
        isBackendConnected = false;
        updateBackendStatusBadge(false);

        const gateBanner = document.getElementById("admin-gate-error-banner");
        const gateText = document.getElementById("admin-gate-error-text");
        if (gateBanner && gateText) {
          gateText.textContent = "Switched from User Mode. Please sign in with your authorized Google Admin account.";
          gateBanner.style.display = "flex";
        }
        initGoogleAdminButton();
        return;
      }

      const meRes = await fetch(`${API_ROOT}/auth/me`, {
        method: "GET",
        credentials: "include",
        headers: {
          "Accept": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          ...(authToken ? { "Authorization": `Bearer ${authToken}` } : {})
        }
      });

      if (meRes.ok) {
        const user = await meRes.json();
        if (user && user.role === "admin") {
          // Authorized admin confirmed - reveal dashboard and initialize
          const gate = document.getElementById("admin-auth-gate");
          if (gate) gate.style.display = "none";
          const root = document.getElementById("app-root");
          if (root) root.style.display = "";

          updateAdminProfileDisplay(user);
          isBackendConnected = true;
          updateBackendStatusBadge(true);

          initRouting();
          initGlobalControls();
          renderAllViews();
          handleKeyboardShortcuts();
          await fetchAllLiveTelemetry();
          initPollingTimer();
          return;
        }
      }
    } catch (e) {
      console.warn("Auth check probe error:", e);
    }

    // Not authenticated or not admin: strictly lock portal and show Admin Sign-In Gate
    authToken = null;
    sessionStorage.removeItem("admin_access_token");
    localStorage.removeItem("admin_access_token");
    isBackendConnected = false;
    updateBackendStatusBadge(false);
    updateAdminProfileDisplay(null);

    const root = document.getElementById("app-root");
    if (root) root.style.display = "none";
    const gate = document.getElementById("admin-auth-gate");
    if (gate) gate.style.display = "flex";

    initGoogleAdminButton();
  }

  function updateBackendStatusBadge(connected) {
    isBackendConnected = connected;
    const statusDot = document.querySelector(".backend-status-pill .status-dot-active, .backend-status-pill .status-dot-inactive");
    const statusText = document.querySelector(".backend-status-pill div span:last-child");
    const lastCheck = document.getElementById("lastCheckTimeDisplay");

    if (statusDot) {
      if (connected) {
        statusDot.className = "status-dot-active";
        statusDot.style.backgroundColor = "";
      } else {
        statusDot.className = "status-dot-inactive";
        statusDot.style.backgroundColor = "var(--error, #ba1a1a)";
      }
    }
    if (statusText) {
      statusText.textContent = connected ? "Live Backend" : "Backend Offline";
    }
    if (lastCheck) {
      lastCheck.textContent = connected ? "Connected" : "Offline";
    }
  }

  // ---------- ASYNCHRONOUS DATA FETCHERS ----------
  async function fetchAllLiveTelemetry() {
    try {
      await Promise.allSettled([
        fetchHealth(),
        fetchMetrics(activeRangeSelection || "24h"),
        fetchTraces(),
        fetchQuality(),
        fetchSafety(),
        fetchMemory(),
        fetchAudit(),
        fetchUserTrackingData()
      ]);
    } catch (err) {
      console.warn("Using offline authentic dataset fallback:", err);
    }
  }

  async function fetchHealth() {
    try {
      const res = await apiRequest("/health");
      if (res.ok) {
        const data = await res.json();
        state.health = data;
        isBackendConnected = true;
        updateBackendStatusBadge(true);
        renderHealthView();
      }
    } catch (e) {
      // Preserve authentic dataset in state
    }
  }

  async function fetchMetrics(range = "24h") {
    try {
      const res = await apiRequest(`/metrics/summary?time_range=${range}`);
      if (res.ok) {
        const data = await res.json();
        if (!state.metrics.ranges) state.metrics.ranges = {};
        state.metrics.ranges[range] = data;
        updateMetricsRange(range);
      }
    } catch (e) {
      // Preserve authentic dataset in state
    }
  }

  async function fetchTraces() {
    try {
      const res = await apiRequest("/traces?limit=100");
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          state.traces = data;
          renderTracesView();
          renderTraceWaterfall(activeTraceId);
        }
      }
    } catch (e) {
      // Backend offline
    }
  }

  async function fetchQuality() {
    try {
      const [sumRes, scoresRes, reviewsRes] = await Promise.all([
        apiRequest("/quality/summary"),
        apiRequest("/quality/scores?limit=100"),
        apiRequest("/quality/human-reviews")
      ]);

      if (sumRes.ok) state.quality.summary = await sumRes.json();
      if (scoresRes.ok) state.quality.scores = await scoresRes.json();
      if (reviewsRes.ok) state.quality.human_reviews = await reviewsRes.json();
      renderQualityView();
    } catch (e) {
      // Preserve authentic dataset in state
    }
  }

  async function fetchSafety() {
    try {
      const filters = state.safety.filters;
      const params = new URLSearchParams({ limit: "200", source: filters.source || "production" });
      if (filters.check_type) params.set("check_type", filters.check_type);
      if (filters.outcome) params.set("outcome", filters.outcome);
      const summaryParams = new URLSearchParams({ source: filters.source || "production" });

      const [eventsRes, summaryRes, redteamRes, historyRes] = await Promise.all([
        apiRequest(`/safety/events?${params.toString()}`),
        apiRequest(`/safety/summary?${summaryParams.toString()}`),
        apiRequest("/safety/redteam"),
        apiRequest("/safety/redteam/history?limit=20")
      ]);

      if (eventsRes.ok) state.safety.events = await eventsRes.json();
      if (summaryRes.ok) state.safety.summary = await summaryRes.json();
      if (historyRes.ok) state.safety.history = await historyRes.json();
      if (!redteamRunInProgress && redteamRes.ok) {
        state.safety.redteam = await redteamRes.json();
      } else if (!redteamRunInProgress && redteamRes.status === 404) {
        state.safety.redteam = null;
      }
      renderSafetyView();
    } catch (e) {
      // Preserve authentic dataset in state
    }
  }

  async function fetchMemory() {
    try {
      const [reportsRes, cacheRes, sessionsRes] = await Promise.all([
        apiRequest("/memory/reports?limit=50"),
        apiRequest("/memory/cache?limit=100"),
        apiRequest("/memory/sessions?limit=50")
      ]);

      if (reportsRes.ok) state.memory.ltm_reports = await reportsRes.json();
      if (cacheRes.ok) state.memory.cache_entries = await cacheRes.json();
      if (sessionsRes.ok) state.memory.sessions = await sessionsRes.json();
      renderMemoryView();
    } catch (e) {
      // Preserve authentic dataset in state
    }
  }

  async function fetchAudit() {
    try {
      const [auditRes, userActivityRes, configRes] = await Promise.all([
        apiRequest("/audit/logs?limit=200"),
        apiRequest("/audit/user-activity?limit=200"),
        apiRequest("/config/draft")
      ]);

      if (auditRes.ok) state.audit.logs = await auditRes.json();
      if (userActivityRes.ok) state.audit.user_activity = await userActivityRes.json();
      if (configRes.ok) state.audit.config_draft = await configRes.json();
      renderAuditView();
    } catch (e) {
      // Preserve authentic dataset in state
    }
  }

  async function fetchUserTrackingData() {
    try {
      const statsRes = await apiRequest("/tracking/stats");
      if (statsRes.ok) {
        state.userTracking.stats = await statsRes.json();
      }

      const qParams = new URLSearchParams({
        limit: String(state.userTracking.limit),
        offset: String(state.userTracking.page * state.userTracking.limit)
      });
      if (state.userTracking.search) qParams.append("search", state.userTracking.search);
      if (state.userTracking.status_filter) qParams.append("status", state.userTracking.status_filter);
      if (state.userTracking.provider_filter) qParams.append("auth_provider", state.userTracking.provider_filter);

      const usersRes = await apiRequest(`/tracking/users?${qParams.toString()}`);
      if (usersRes.ok) {
        const data = await usersRes.json();
        state.userTracking.users = data.users || [];
        state.userTracking.total_users_count = data.total || 0;
      }

      await fetchUserTrackingActivity();
      renderUserTrackingView();
    } catch (e) {
      console.warn("User tracking live fetch encountered:", e);
    }
  }

  async function fetchUserTrackingActivity() {
    try {
      const qParams = new URLSearchParams({ limit: "100" });
      if (state.userTracking.event_filter) qParams.append("event_type", state.userTracking.event_filter);
      const actRes = await apiRequest(`/tracking/activity?${qParams.toString()}`);
      if (actRes.ok) {
        const data = await actRes.json();
        state.userTracking.activities = data.activities || [];
      }
    } catch (e) {
      console.warn("Activity live fetch encountered:", e);
    }
  }

  // ---------- ROUTING & VIEW NAVIGATION ----------
  function initRouting() {
    const panels = document.querySelectorAll(".admin-view-panel");
    if (!panels || panels.length === 0) {
      // In standalone views (ui/admin/views/*.html), let standard links navigate natively
      return;
    }

    const hash = window.location.hash.replace("#", "");
    const validTabs = [
      "overview-health",
      "metrics-latency",
      "agent-traces",
      "quality-judge",
      "safety-red-team",
      "memory-cache",
      "audit-logs-config",
      "user-tracking"
    ];

    if (validTabs.includes(hash)) {
      currentTab = hash;
    }

    const navLinks = document.querySelectorAll("aside nav a[data-path]");
    navLinks.forEach((link) => {
      link.addEventListener("click", (e) => {
        e.preventDefault();
        const targetTab = link.getAttribute("data-path");
        switchTab(targetTab);
      });
    });

    updateNavigationUI();
  }

  function switchTab(tabId) {
    currentTab = tabId;
    window.location.hash = tabId;
    updateNavigationUI();

    document.querySelectorAll(".admin-view-panel").forEach((panel) => {
      panel.classList.add("hidden");
    });

    const activePanel = document.getElementById(`panel-${tabId}`);
    if (activePanel) {
      activePanel.classList.remove("hidden");
      window.scrollTo({ top: 0, behavior: "smooth" });
    }

    // Refresh live telemetry for newly selected tab
    refreshActiveTabData(tabId);
  }

  async function refreshActiveTabData(tabId = currentTab) {
    if (!isBackendConnected) return;
    try {
      if (tabId === "overview-health") {
        await fetchHealth();
      } else if (tabId === "metrics-latency") {
        await fetchMetrics(activeRangeSelection || "24h");
      } else if (tabId === "agent-traces") {
        await fetchTraces();
      } else if (tabId === "quality-judge") {
        await fetchQuality();
      } else if (tabId === "safety-red-team") {
        await fetchSafety();
      } else if (tabId === "memory-cache") {
        await fetchMemory();
      } else if (tabId === "audit-logs-config") {
        await fetchAudit();
      } else if (tabId === "user-tracking") {
        await fetchUserTrackingData();
      }
    } catch (e) {
      console.warn(`Telemetry refresh for ${tabId} encountered:`, e);
    }
  }

  function updateNavigationUI() {
    const navLinks = document.querySelectorAll("aside nav a[data-path]");
    navLinks.forEach((link) => {
      const path = link.getAttribute("data-path");
      if (path === currentTab) {
        link.classList.add("active");
      } else {
        link.classList.remove("active");
      }
    });

    const breadcrumbTitle = document.getElementById("admin-breadcrumb-title");
    if (breadcrumbTitle) {
      const tabTitles = {
        "overview-health": "Overview & Health",
        "metrics-latency": "Metrics & Latency",
        "agent-traces": "Agent Traces",
        "quality-judge": "Quality & LLM-as-a-Judge",
        "safety-red-team": "Safety & Red-Team",
        "memory-cache": "Memory & Cache",
        "audit-logs-config": "Audit Logs & Config",
        "user-tracking": "User Tracking & Activity"
      };
      breadcrumbTitle.textContent = tabTitles[currentTab] || "Overview & Health";
    }
  }

  // ---------- GLOBAL HEADER CONTROLS ----------
  function initGlobalControls() {
    initSafetyControls();

    const intervalSelect = document.getElementById("headerIntervalSelect");
    if (intervalSelect) {
      intervalSelect.addEventListener("change", (e) => {
        const val = e.target.value;
        if (val === "paused") {
          activeRefreshCadence = 0;
          showToast("Live polling paused", "info");
        } else {
          activeRefreshCadence = parseInt(val, 10) || 15;
          secondsSinceLastCheck = 0;
          showToast(`Polling cadence set to ${activeRefreshCadence}s`, "info");
        }
      });
    }

    const refreshBtn = document.getElementById("headerRefreshBtn");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", async () => {
        const icon = refreshBtn.querySelector(".material-symbols-outlined");
        if (icon) icon.classList.add("admin-spin");
        refreshBtn.disabled = true;

        try {
          if (isBackendConnected) {
            await fetchAllLiveTelemetry();
            renderAllViews();
            showToast("Telemetry successfully refreshed from live backend", "success");
          } else {
            simulateTelemetryTick();
            renderAllViews();
            showToast("Telemetry updated (offline simulation)", "info");
          }
          secondsSinceLastCheck = 0;
          const lastCheckEl = document.getElementById("lastCheckTimeDisplay");
          if (lastCheckEl) lastCheckEl.textContent = "Just now";
        } catch (err) {
          console.error("Manual refresh error:", err);
          showToast("Failed to refresh telemetry", "error");
        } finally {
          setTimeout(() => {
            if (icon) icon.classList.remove("admin-spin");
            refreshBtn.disabled = false;
          }, 450);
        }
      });
    }

    // Profile Dropdown Toggle
    const btnProfileTrigger = document.getElementById("btn-profile-trigger");
    const profileDropdown = document.getElementById("profile-dropdown");
    if (btnProfileTrigger && profileDropdown) {
      btnProfileTrigger.addEventListener("click", (e) => {
        e.stopPropagation();
        const isOpen = profileDropdown.classList.contains("show");
        profileDropdown.classList.toggle("show");
        btnProfileTrigger.classList.toggle("active", !isOpen);
      });
    }

    // Export Dropdown Toggle
    const headerExportBtn = document.getElementById("headerExportBtn");
    const exportDropdownMenu = document.getElementById("exportDropdownMenu");
    if (headerExportBtn && exportDropdownMenu) {
      headerExportBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        exportDropdownMenu.classList.toggle("show");
      });
    }

    // Close Dropdowns on Click Outside
    document.addEventListener("click", (e) => {
      const profileContainer = document.getElementById("profile-container");
      if (profileContainer && !profileContainer.contains(e.target)) {
        profileDropdown?.classList.remove("show");
        btnProfileTrigger?.classList.remove("active");
      }
      const exportContainer = headerExportBtn?.closest(".relative-dropdown-container");
      if (exportContainer && !exportContainer.contains(e.target)) {
        exportDropdownMenu?.classList.remove("show");
      }
    });

    // Mobile Sidebar Toggle
    const btnToggleSidebar = document.getElementById("btn-toggle-sidebar");
    const sidebarBackdrop = document.getElementById("sidebar-backdrop");
    const sidebar = document.querySelector("aside.sidebar");
    if (btnToggleSidebar && sidebar) {
      btnToggleSidebar.addEventListener("click", (e) => {
        e.stopPropagation();
        sidebar.classList.toggle("open");
        sidebarBackdrop?.classList.toggle("active");
      });
    }
    if (sidebarBackdrop && sidebar) {
      sidebarBackdrop.addEventListener("click", () => {
        sidebar.classList.remove("open");
        sidebarBackdrop.classList.remove("active");
      });
    }

    // Switch to User Mode Triggers
    const btnSidebarSwitchUser = document.getElementById("btn-sidebar-switch-user");
    const btnSwitchUserDropdown = document.getElementById("btn-switch-to-user-dropdown");
    const profileSwitchUser = document.getElementById("profile-switch-user");
    const profileSwitchAdmin = document.getElementById("profile-switch-admin");

    [btnSidebarSwitchUser, btnSwitchUserDropdown, profileSwitchUser].forEach((btn) => {
      if (btn) {
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          profileDropdown?.classList.remove("show");
          btnProfileTrigger?.classList.remove("active");
          openSwitchUserModal();
        });
      }
    });

    if (profileSwitchAdmin) {
      profileSwitchAdmin.addEventListener("click", (e) => {
        e.stopPropagation();
        showToast("Already operating in Admin Mode", "info");
      });
    }

    // Modal 3 (Switch to User / Admin Login) Controls
    const switchTabUser = document.getElementById("switch-tab-user");
    const switchTabAdmin = document.getElementById("switch-tab-admin");
    const googleSection = document.getElementById("googleAdminAuthSection");
    const modalTitle = document.getElementById("switch-user-modal-title");
    const modalSubtitle = document.getElementById("switch-user-modal-subtitle");
    const btnSubmitText = document.getElementById("btn-switch-user-text");
    const emailInput = document.getElementById("switchUserEmailInput");
    const errBanner = document.getElementById("switch-user-error-banner");

    if (switchTabUser) {
      switchTabUser.addEventListener("click", () => {
        switchTabUser.classList.add("active");
        switchTabAdmin?.classList.remove("active");
        if (googleSection) googleSection.style.display = "none";
        if (modalTitle) modalTitle.textContent = "Sign In as User";
        if (modalSubtitle) modalSubtitle.textContent = "Enter user credentials to switch to User Mode";
        if (btnSubmitText) btnSubmitText.textContent = "Sign In as User";
        if (emailInput) emailInput.value = "user@platform.ai";
        if (errBanner) errBanner.style.display = "none";
      });
    }
    if (switchTabAdmin) {
      switchTabAdmin.addEventListener("click", () => {
        switchTabAdmin.classList.add("active");
        switchTabUser?.classList.remove("active");
        if (googleSection) googleSection.style.display = "flex";
        if (modalTitle) modalTitle.textContent = "Admin Portal Sign In";
        if (modalSubtitle) modalSubtitle.textContent = "Sign in with an authorized Google account or admin credentials";
        if (btnSubmitText) btnSubmitText.textContent = "Sign In as Admin";
        if (emailInput) emailInput.value = "admin@platform.ai";
        if (errBanner) errBanner.style.display = "none";
        initGoogleAdminButton();
      });
    }

    const btnToggleSwitchPass = document.getElementById("btn-toggle-switch-pass");
    const switchPassInput = document.getElementById("switchUserPasswordInput");
    const switchPassIcon = document.getElementById("switch-pass-toggle-icon");
    if (btnToggleSwitchPass && switchPassInput) {
      btnToggleSwitchPass.addEventListener("click", () => {
        const isPass = switchPassInput.type === "password";
        switchPassInput.type = isPass ? "text" : "password";
        if (switchPassIcon) {
          switchPassIcon.textContent = isPass ? "visibility_off" : "visibility";
        }
      });
    }

    const switchUserForm = document.getElementById("switchUserForm");
    const btnSubmitSwitchUser = document.getElementById("btn-submit-switch-user");
    if (switchUserForm) {
      switchUserForm.addEventListener("submit", (e) => {
        e.preventDefault();
        verifyAndSwitchToUser();
      });
    }
    if (btnSubmitSwitchUser) {
      btnSubmitSwitchUser.addEventListener("click", (e) => {
        e.preventDefault();
        verifyAndSwitchToUser();
      });
    }

    const btnCloseSwitchModal = document.getElementById("btn-close-switch-modal");
    if (btnCloseSwitchModal) {
      btnCloseSwitchModal.addEventListener("click", closeAllModals);
    }

    const exportCsvBtn = document.getElementById("exportCsvAction");
    const exportJsonBtn = document.getElementById("exportJsonAction");
    if (exportCsvBtn) exportCsvBtn.addEventListener("click", () => exportScoresData("csv"));
    if (exportJsonBtn) exportJsonBtn.addEventListener("click", () => exportScoresData("json"));

    const searchInput = document.getElementById("headerGlobalSearch");
    if (searchInput) {
      searchInput.addEventListener("input", (e) => {
        handleGlobalSearch(e.target.value);
      });
    }

    const logoutBtn = document.getElementById("headerLogoutBtn");
    if (logoutBtn) {
      logoutBtn.addEventListener("click", () => {
        profileDropdown?.classList.remove("show");
        btnProfileTrigger?.classList.remove("active");
        lockAdminSession();
      });
    }

    document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) {
          closeAllModals();
        }
      });
    });

    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", closeAllModals);
    });

    const confirmInput = document.getElementById("destructiveConfirmInput");
    const confirmExecuteBtn = document.getElementById("destructiveExecuteBtn");
    if (confirmInput && confirmExecuteBtn) {
      confirmInput.addEventListener("input", (e) => {
        const text = e.target.value.trim();
        confirmExecuteBtn.disabled = text !== "CONFIRM";
        if (text === "CONFIRM") {
          confirmExecuteBtn.classList.remove("opacity-50", "cursor-not-allowed");
        } else {
          confirmExecuteBtn.classList.add("opacity-50", "cursor-not-allowed");
        }
      });

      confirmExecuteBtn.addEventListener("click", executePendingDestructiveAction);
    }

    const humanReviewForm = document.getElementById("humanReviewForm");
    if (humanReviewForm) {
      humanReviewForm.addEventListener("submit", (e) => {
        e.preventDefault();
        submitHumanReview();
      });
    }

    // User Tracking & Activity Ledger Controls
    const btnRefreshTracking = document.getElementById("btnRefreshUserTracking");
    if (btnRefreshTracking) {
      btnRefreshTracking.addEventListener("click", () => {
        showToast("Refreshing user tracking telemetry...", "info");
        fetchUserTrackingData();
      });
    }

    const subtabUsers = document.getElementById("subtabUsersList");
    const subtabActivity = document.getElementById("subtabActivityLogs");
    const paneUsers = document.getElementById("paneUsersList");
    const paneActivity = document.getElementById("paneActivityLogs");

    if (subtabUsers && subtabActivity && paneUsers && paneActivity) {
      subtabUsers.addEventListener("click", () => {
        subtabUsers.classList.add("active");
        subtabActivity.classList.remove("active");
        paneUsers.style.display = "block";
        paneActivity.style.display = "none";
      });

      subtabActivity.addEventListener("click", () => {
        subtabActivity.classList.add("active");
        subtabUsers.classList.remove("active");
        paneActivity.style.display = "block";
        paneUsers.style.display = "none";
      });
    }

    const userSearchInput = document.getElementById("filterUserSearch");
    if (userSearchInput) {
      let debounceTimer = null;
      userSearchInput.addEventListener("input", (e) => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          state.userTracking.search = e.target.value.trim();
          state.userTracking.page = 0;
          fetchUserTrackingData();
        }, 300);
      });
    }

    const filterStatus = document.getElementById("filterUserStatus");
    if (filterStatus) {
      filterStatus.addEventListener("change", (e) => {
        state.userTracking.status_filter = e.target.value;
        state.userTracking.page = 0;
        fetchUserTrackingData();
      });
    }

    const filterProvider = document.getElementById("filterUserProvider");
    if (filterProvider) {
      filterProvider.addEventListener("change", (e) => {
        state.userTracking.provider_filter = e.target.value;
        state.userTracking.page = 0;
        fetchUserTrackingData();
      });
    }

    const filterActEvent = document.getElementById("filterActivityEvent");
    if (filterActEvent) {
      filterActEvent.addEventListener("change", (e) => {
        state.userTracking.event_filter = e.target.value;
        fetchUserTrackingActivity().then(renderUserTrackingView);
      });
    }

    const btnReloadAct = document.getElementById("btnRefreshActivity");
    if (btnReloadAct) {
      btnReloadAct.addEventListener("click", () => {
        fetchUserTrackingActivity().then(renderUserTrackingView);
      });
    }

    // Audit logs filter controls
    const filterAuditActor = document.getElementById("filterAuditActor");
    if (filterAuditActor) {
      let auditDebounce = null;
      filterAuditActor.addEventListener("input", (e) => {
        clearTimeout(auditDebounce);
        auditDebounce = setTimeout(() => {
          state.audit.actor_filter = e.target.value.trim();
          renderAuditView();
        }, 200);
      });
    }

    const filterAuditAction = document.getElementById("filterAuditAction");
    if (filterAuditAction) {
      filterAuditAction.addEventListener("change", (e) => {
        state.audit.action_filter = e.target.value;
        renderAuditView();
      });
    }

    const filterAuditStartDate = document.getElementById("filterAuditStartDate");
    if (filterAuditStartDate) {
      filterAuditStartDate.addEventListener("change", (e) => {
        state.audit.start_date = e.target.value;
        renderAuditView();
      });
    }

    const filterAuditEndDate = document.getElementById("filterAuditEndDate");
    if (filterAuditEndDate) {
      filterAuditEndDate.addEventListener("change", (e) => {
        state.audit.end_date = e.target.value;
        renderAuditView();
      });
    }

    const btnResetAuditFilters = document.getElementById("btnResetAuditFilters");
    if (btnResetAuditFilters) {
      btnResetAuditFilters.addEventListener("click", () => {
        state.audit.actor_filter = "";
        state.audit.action_filter = "";
        state.audit.start_date = "";
        state.audit.end_date = "";
        if (filterAuditActor) filterAuditActor.value = "";
        if (filterAuditAction) filterAuditAction.value = "";
        if (filterAuditStartDate) filterAuditStartDate.value = "";
        if (filterAuditEndDate) filterAuditEndDate.value = "";
        renderAuditView();
      });
    }

    const btnPrevPage = document.getElementById("btnUserPrevPage");
    if (btnPrevPage) {
      btnPrevPage.addEventListener("click", () => {
        if (state.userTracking.page > 0) {
          state.userTracking.page--;
          fetchUserTrackingData();
        }
      });
    }

    const btnNextPage = document.getElementById("btnUserNextPage");
    if (btnNextPage) {
      btnNextPage.addEventListener("click", () => {
        state.userTracking.page++;
        fetchUserTrackingData();
      });
    }

    const btnCloseUserModal = document.getElementById("btnCloseUserDetailModal");
    if (btnCloseUserModal) {
      btnCloseUserModal.addEventListener("click", closeUserDetailModal);
    }

    const userDetailBackdrop = document.getElementById("userDetailModalBackdrop");
    if (userDetailBackdrop) {
      userDetailBackdrop.addEventListener("click", (e) => {
        if (e.target === userDetailBackdrop) {
          closeUserDetailModal();
        }
      });
    }
  }

  // ---------- POLLING & PROBE ENGINE ----------
  function initPollingTimer() {
    if (pollIntervalTimer) clearInterval(pollIntervalTimer);

    pollIntervalTimer = setInterval(() => {
      secondsSinceLastCheck++;
      const lastCheckEl = document.getElementById("lastCheckTimeDisplay");
      if (lastCheckEl) {
        lastCheckEl.textContent = `${secondsSinceLastCheck}s ago`;
      }

      if (activeRefreshCadence > 0 && secondsSinceLastCheck >= activeRefreshCadence) {
        secondsSinceLastCheck = 0;
        if (isBackendConnected) {
          fetchHealth();
          refreshActiveTabData(currentTab);
        } else {
          simulateTelemetryTick();
        }
      }
    }, 1000);
  }

  function simulateTelemetryTick() {
    const deps = state.health.dependencies;
    if (deps) {
      if (deps.redis) deps.redis.latency_ms = parseFloat((1.0 + Math.random() * 0.4).toFixed(1));
      if (deps.postgres) deps.postgres.latency_ms = parseFloat((3.8 + Math.random() * 1.2).toFixed(1));
      if (deps.groq) deps.groq.latency_ms = parseFloat((165 + Math.random() * 35).toFixed(1));
      if (deps.ollama) deps.ollama.latency_ms = parseFloat((12.5 + Math.random() * 3.0).toFixed(1));
      if (deps.tavily) deps.tavily.latency_ms = parseFloat((195 + Math.random() * 40).toFixed(1));
    }

    if (state.health.process) {
      state.health.process.uptime_seconds += activeRefreshCadence;
    }

    if (Array.isArray(state.memory.cache_entries)) {
      state.memory.cache_entries.forEach((item) => {
        if (item.ttl_remaining_seconds > 0) {
          item.ttl_remaining_seconds -= activeRefreshCadence;
        }
      });
    }

    if (Array.isArray(state.memory.sessions)) {
      state.memory.sessions.forEach((item) => {
        if (item.ttl_seconds_remaining > 0) {
          item.ttl_seconds_remaining -= activeRefreshCadence;
        }
      });
    }

    renderHealthView();
    renderMemoryView();
  }

  // ---------- VIEW RENDERING FUNCTIONS ----------
  function renderAllViews() {
    renderHealthView();
    renderMetricsView();
    renderTracesView();
    renderQualityView();
    renderSafetyView();
    renderMemoryView();
    renderAuditView();
    renderUserTrackingView();
    renderTraceWaterfall(activeTraceId);
  }

  // 1. Health View
  function renderHealthView() {
    const deps = state.health.dependencies || {};
    const proc = state.health.process || null;

    const uptimeEl = document.getElementById("healthUptimeDisplay");
    const pidEl = document.getElementById("healthPidDisplay");
    const pyVerEl = document.getElementById("healthPythonDisplay");

    if (proc && proc.pid) {
      const hours = Math.floor((proc.uptime_seconds || 0) / 3600);
      const minutes = Math.floor(((proc.uptime_seconds || 0) % 3600) / 60);
      if (uptimeEl) uptimeEl.textContent = `${hours}h ${minutes}m`;
      if (pidEl) pidEl.textContent = `${proc.pid}`;
      if (pyVerEl) pyVerEl.textContent = `Python ${proc.python_version || ""} (${proc.platform || ""})`.trim();
    } else {
      if (uptimeEl) uptimeEl.textContent = "—";
      if (pidEl) pidEl.textContent = "—";
      if (pyVerEl) pyVerEl.textContent = "—";
    }

    for (const [key, dep] of Object.entries(deps)) {
      const rttEl = document.getElementById(`rtt-${key}`);
      const statusPill = document.getElementById(`status-${key}`);

      if (rttEl) {
        rttEl.textContent = dep.latency_ms !== null && dep.latency_ms !== undefined ? `${dep.latency_ms} ms` : "—";
      }
      if (statusPill && dep.status) {
        const isHealthy = dep.status === "healthy";
        const icon = isHealthy ? "check_circle" : "warning";
        statusPill.className = isHealthy ? "probe-status-badge" : "probe-status-badge error";
        statusPill.innerHTML = `
          <span class="material-symbols-outlined text-[13px]">${icon}</span>
          <span class="capitalize">${dep.status}</span>
        `;
      }
    }

    }

  // 2. Metrics & Latency View
  function renderMetricsView() {
    const rangeButtons = document.querySelectorAll(".metrics-range-btn");
    rangeButtons.forEach((btn) => {
      const range = btn.getAttribute("data-range");
      if (range === (activeRangeSelection || "24h")) {
        btn.classList.add("active");
      } else {
        btn.classList.remove("active");
      }
      btn.onclick = () => {
        activeRangeSelection = range;
        rangeButtons.forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        if (isBackendConnected) {
          fetchMetrics(range);
        } else {
          updateMetricsRange(range);
        }
      };
    });

    updateMetricsRange(activeRangeSelection || "24h");
  }

  function updateMetricsRange(range) {
    const m = (state.metrics.ranges && state.metrics.ranges[range])
      ? state.metrics.ranges[range]
      : (state.metrics.ranges ? state.metrics.ranges["24h"] : null);

    const p50El = document.getElementById("metricP50");
    const p90El = document.getElementById("metricP90");
    const p95El = document.getElementById("metricP95");
    const p99El = document.getElementById("metricP99");
    const avgEl = document.getElementById("metricAvg");
    const minMaxEl = document.getElementById("metricMinMax");
    const totalReqEl = document.getElementById("metricTotalRequests");
    const errorRateEl = document.getElementById("metricErrorRate");
    const cacheHitEl = document.getElementById("metricCacheHitRate");
    const fallbacksEl = document.getElementById("metricFallbacks");
    const searchCallsEl = document.getElementById("metricSearchCalls");
    const totalTokensEl = document.getElementById("metricTotalTokens");
    const tokensSubEl = document.getElementById("metricTokensSub");

    if (!m) {
      if (p50El) p50El.textContent = "—";
      if (p90El) p90El.textContent = "—";
      if (p95El) p95El.textContent = "—";
      if (p99El) p99El.textContent = "—";
      if (avgEl) avgEl.textContent = "—";
      if (minMaxEl) minMaxEl.textContent = "—";
      if (totalReqEl) totalReqEl.textContent = "0";
      if (errorRateEl) errorRateEl.textContent = "0.00%";
      if (cacheHitEl) cacheHitEl.textContent = "0.0%";
      if (fallbacksEl) fallbacksEl.textContent = "0";
      if (searchCallsEl) searchCallsEl.textContent = "0";
      if (totalTokensEl) totalTokensEl.textContent = "0";
      if (tokensSubEl) tokensSubEl.textContent = "0 in / 0 out";
      return;
    }

    const lat = m.latency || { p50_ms: 0, p90_ms: 0, p95_ms: 0, p99_ms: 0, avg_ms: 0, min_ms: 0, max_ms: 0 };

    if (p50El) p50El.textContent = lat.p50_ms ? `${((lat.p50_ms || 0) / 1000).toFixed(2)}s` : "—";
    if (p90El) p90El.textContent = lat.p90_ms ? `${((lat.p90_ms || 0) / 1000).toFixed(2)}s` : "—";
    if (p95El) p95El.textContent = lat.p95_ms ? `${((lat.p95_ms || 0) / 1000).toFixed(2)}s` : "—";
    if (p99El) p99El.textContent = lat.p99_ms ? `${((lat.p99_ms || 0) / 1000).toFixed(2)}s` : "—";
    if (avgEl) avgEl.textContent = lat.avg_ms ? `${(lat.avg_ms || 0).toFixed(1)} ms` : "—";
    if (minMaxEl) minMaxEl.textContent = lat.max_ms ? `${(lat.min_ms || 0).toFixed(0)}ms / ${(lat.max_ms || 0).toFixed(0)}ms` : "—";

    if (totalReqEl) totalReqEl.textContent = (m.total_requests || 0).toLocaleString();
    if (errorRateEl) errorRateEl.textContent = `${(m.error_rate_pct || 0).toFixed(2)}%`;
    if (cacheHitEl) cacheHitEl.textContent = `${(m.cache_hit_rate_pct || 0).toFixed(1)}%`;
    if (fallbacksEl) fallbacksEl.textContent = `${m.provider_fallbacks || 0}`;
    if (searchCallsEl) searchCallsEl.textContent = (m.total_search_calls || 0).toLocaleString();

    // Display total tokens consumed and in/out breakdown
    const totalTokens = m.total_tokens || ((m.prompt_tokens || 0) + (m.completion_tokens || 0));
    if (totalTokensEl) totalTokensEl.textContent = totalTokens ? totalTokens.toLocaleString() : "0";
    if (tokensSubEl) tokensSubEl.textContent = `${(m.prompt_tokens || 0).toLocaleString()} in / ${(m.completion_tokens || 0).toLocaleString()} out`;
  }

  // 3. Agent Execution Traces View
  let activeTraceSearchQuery = "";

  function renderTracesView() {
    const tableBody = document.getElementById("tracesTableBody");
    if (!tableBody) return;

    // Synchronize filter buttons with active filter state
    const filterButtons = document.querySelectorAll(".trace-filter-outcome");
    filterButtons.forEach((btn) => {
      const outcome = btn.getAttribute("data-outcome");
      if (outcome === activeTraceOutcomeFilter) {
        btn.classList.add("active");
      } else {
        btn.classList.remove("active");
      }
      btn.onclick = () => {
        activeTraceOutcomeFilter = outcome;
        filterButtons.forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        applyTraceFilters();
      };
    });

    // Wire up search input listener (if present)
    const traceSearchInput = document.getElementById("traceSearchInput");
    if (traceSearchInput && !traceSearchInput.dataset.bound) {
      traceSearchInput.dataset.bound = "true";
      traceSearchInput.addEventListener("input", (e) => {
        activeTraceSearchQuery = e.target.value;
        applyTraceFilters();
      });
    }

    tableBody.innerHTML = "";

    if (!state.traces || state.traces.length === 0) {
      tableBody.innerHTML = `
        <tr>
          <td colspan="7" class="px-space-md py-10 text-center text-on-surface-variant font-mono text-sm">
            <div class="flex flex-col items-center justify-center gap-2">
              <span class="material-symbols-outlined text-3xl text-outline">timeline</span>
              <span class="font-medium text-on-surface">No agent traces recorded yet.</span>
              <span class="text-outline text-xs">Run a research inquiry in User Mode to record and inspect live multi-agent traces.</span>
            </div>
          </td>
        </tr>
      `;
      return;
    }

    state.traces.forEach((trace) => {
      const tr = document.createElement("tr");
      tr.setAttribute("data-outcome", trace.outcome || "success");
      tr.setAttribute("data-request-id", trace.request_id);
      tr.className = `cursor-pointer transition-colors border-b border-surface-container hover:bg-surface-container-high/60 ${
        trace.request_id === activeTraceId ? "bg-surface-container-high font-semibold" : ""
      }`;

      let outcomeBadge = '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-primary/10 text-primary font-label-sm font-semibold"><span class="w-1.5 h-1.5 rounded-full bg-primary"></span>Success</span>';
      if (trace.outcome === "blocked") {
        outcomeBadge = '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-error/10 text-error font-label-sm font-semibold"><span class="w-1.5 h-1.5 rounded-full bg-error"></span>Blocked</span>';
      } else if (trace.outcome === "error") {
        outcomeBadge = '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-secondary/20 text-secondary font-label-sm font-semibold"><span class="w-1.5 h-1.5 rounded-full bg-secondary"></span>Error</span>';
      }

      const cacheBadge = trace.cache_status === "hit"
        ? '<span class="px-1.5 py-0.5 rounded bg-primary/10 text-primary font-label-sm text-[11px] font-mono">HIT</span>'
        : '<span class="px-1.5 py-0.5 rounded bg-surface-container text-outline font-label-sm text-[11px] font-mono">MISS</span>';

      const durationSec = ((trace.duration_ms || 0) / 1000).toFixed(2);
      const scoreStr = trace.overall_score !== null && trace.overall_score !== undefined
        ? `${Number(trace.overall_score).toFixed(1)}/10`
        : "—";

      // Working model and fallback badge
      const workingModel = trace.actual_model || trace.model || "qwen/qwen3.8-27b";
      const totalTok = trace.total_tokens || ((trace.prompt_tokens || 0) + (trace.completion_tokens || 0));

      const fallbackPill = trace.fallback_used
        ? `<span class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 font-semibold text-[10px]" title="${trace.fallback_details || 'Fallback to secondary model executed'}"><span class="material-symbols-outlined text-[12px]">warning</span>Fallback (${workingModel})</span>`
        : `<span class="text-outline text-[10px] font-mono">Direct (${trace.provider || 'groq'})</span>`;

      tr.innerHTML = `
        <td class="px-space-md py-3 font-mono text-primary font-medium text-label-sm">${trace.request_id}</td>
        <td class="px-space-md py-3 text-on-surface">
          <div style="display: flex; flex-direction: column; gap: 4px;">
            <span class="font-medium text-[13px] text-on-surface hover:text-primary transition-colors" style="line-height: 1.35;" title="${trace.topic_preview}">${trace.topic_preview}</span>
            <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
              <span class="font-mono text-[11px] text-on-surface-variant font-medium bg-surface-container px-1.5 py-0.5 rounded" title="Active Working Model">${workingModel}</span>
              ${fallbackPill}
              <span class="font-mono text-primary font-semibold text-[11px] bg-primary/10 px-1.5 py-0.5 rounded" title="Prompt: ${(trace.prompt_tokens || 0).toLocaleString()} | Completion: ${(trace.completion_tokens || 0).toLocaleString()}">
                ${totalTok ? `${totalTok.toLocaleString()} tok` : "—"}
              </span>
            </div>
          </div>
        </td>
        <td class="px-space-md py-3">${outcomeBadge}</td>
        <td class="px-space-md py-3 text-on-surface-variant font-mono text-label-sm">${durationSec}s</td>
        <td class="px-space-md py-3 text-center">${cacheBadge}</td>
        <td class="px-space-md py-3 font-mono font-semibold text-primary text-label-sm">${scoreStr}</td>
        <td class="px-space-md py-3 text-right">
          <button class="p-1 rounded text-outline hover:text-primary transition-colors" title="Inspect Trace Waterfall">
            <span class="material-symbols-outlined text-[18px]">visibility</span>
          </button>
        </td>
      `;

      tr.onclick = () => {
        activeTraceId = trace.request_id;
        // Fast, smooth selection without rebuilding the DOM or losing scroll
        tableBody.querySelectorAll("tr").forEach((r) => r.classList.remove("bg-surface-container-high", "font-semibold"));
        tr.classList.add("bg-surface-container-high", "font-semibold");
        renderTraceWaterfall(trace.request_id);
      };

      tableBody.appendChild(tr);
    });

    applyTraceFilters();
  }

  function applyTraceFilters() {
    const tableBody = document.getElementById("tracesTableBody");
    if (!tableBody) return;

    const query = (activeTraceSearchQuery || "").toLowerCase().trim();
    const rows = tableBody.querySelectorAll("tr[data-outcome]");
    rows.forEach((row) => {
      const outcome = row.getAttribute("data-outcome");
      const text = row.textContent.toLowerCase();
      const matchesOutcome = activeTraceOutcomeFilter === "all" || outcome === activeTraceOutcomeFilter;
      const matchesQuery = !query || text.includes(query);

      if (matchesOutcome && matchesQuery) {
        row.style.display = "";
      } else {
        row.style.display = "none";
      }
    });
  }

  function renderTraceWaterfall(requestId) {
    const trace = (state.traces && state.traces.length > 0)
      ? (state.traces.find((t) => t.request_id === requestId) || state.traces[0])
      : null;

    const titleEl = document.getElementById("waterfallTopicTitle");
    const idEl = document.getElementById("waterfallRequestId");
    const timeEl = document.getElementById("waterfallDuration");
    const modelEl = document.getElementById("waterfallModel");
    const modelBadge = document.getElementById("waterfallModelBadge");
    const fallbackBadge = document.getElementById("waterfallFallbackBadge");
    const tokensBadge = document.getElementById("waterfallTokensBadge");
    const costBadge = document.getElementById("waterfallCostBadge");
    const fallbackAlert = document.getElementById("waterfallFallbackAlert");
    const fallbackText = document.getElementById("waterfallFallbackText");
    const container = document.getElementById("waterfallStepsContainer");

    const processTokensSec = document.getElementById("waterfallProcessTokensSection");
    const processTokensTotalEl = document.getElementById("waterfallProcessTokensTotal");
    const processTokensBar = document.getElementById("waterfallProcessTokensBar");
    const processTokensChips = document.getElementById("waterfallProcessTokensChips");

    if (!trace) {
      if (titleEl) titleEl.textContent = "No Trace Selected";
      if (idEl) idEl.textContent = "—";
      if (timeEl) timeEl.textContent = "0.00s";
      if (modelEl) modelEl.textContent = "—";
      if (modelBadge) modelBadge.textContent = "—";
      if (fallbackBadge) fallbackBadge.textContent = "—";
      if (tokensBadge) tokensBadge.textContent = "—";
      if (costBadge) costBadge.textContent = "—";
      if (fallbackAlert) fallbackAlert.style.display = "none";
      if (processTokensSec) processTokensSec.style.display = "none";
      if (container) {
        container.innerHTML = `
          <div class="py-12 text-center text-on-surface-variant">
            <span class="material-symbols-outlined text-4xl text-outline mb-2">schema</span>
            <p class="font-body-md font-medium text-on-surface">No trace execution steps to display</p>
            <p class="font-body-sm text-outline mt-1">Submit a research query in User Mode to inspect live multi-agent execution steps here.</p>
          </div>
        `;
      }
      return;
    }

    if (titleEl) titleEl.textContent = trace.topic_preview;
    if (idEl) idEl.textContent = `${trace.request_id} • ${trace.session_id}`;
    if (timeEl) timeEl.textContent = `${((trace.duration_ms || 0) / 1000).toFixed(2)}s total`;

    // Active working model
    const workingModel = trace.actual_model || trace.model || "qwen/qwen3.8-27b";
    if (modelEl) modelEl.textContent = `${trace.provider || "groq"} / ${workingModel}`;
    if (modelBadge) modelBadge.textContent = `${workingModel} (${trace.provider || "system"})`;

    // Fallback status
    if (fallbackBadge) {
      if (trace.fallback_used) {
        fallbackBadge.innerHTML = `<span style="color: #b45309; font-weight: 700;">⚠️ Fallback Triggered</span>`;
      } else {
        fallbackBadge.innerHTML = `<span style="color: var(--primary); font-weight: 600;">✓ Primary Direct (${trace.provider || 'groq'})</span>`;
      }
    }

    if (fallbackAlert) {
      if (trace.fallback_used) {
        fallbackAlert.style.display = "flex";
        if (fallbackText) {
          fallbackText.textContent = trace.fallback_details || `Primary model failed -> Fallback to Ollama (${workingModel}) executed.`;
        }
      } else {
        fallbackAlert.style.display = "none";
      }
    }

    // Token consumption summary
    const totalTok = trace.total_tokens || ((trace.prompt_tokens || 0) + (trace.completion_tokens || 0));
    if (tokensBadge) {
      tokensBadge.textContent = `${(totalTok || 0).toLocaleString()} tok (${trace.prompt_tokens || 0} in / ${trace.completion_tokens || 0} out)`;
    }

    // Cost / score
    const costUsd = trace.estimated_cost_usd !== undefined && trace.estimated_cost_usd !== null
      ? `$${Number(trace.estimated_cost_usd).toFixed(5)}`
      : "$0.00000";
    const scoreVal = trace.overall_score !== null && trace.overall_score !== undefined
      ? `${Number(trace.overall_score).toFixed(1)}/10`
      : "—";
    if (costBadge) {
      costBadge.textContent = `${costUsd} • Score: ${scoreVal}`;
    }

    // Process Token Accounting for Search, Summarize, Write, Verify, Router
    const processTokens = {
      router: { prompt: 0, comp: 0, total: 0 },
      search: { prompt: 0, comp: 0, total: 0, count: 0 },
      summarize: { prompt: 0, comp: 0, total: 0 },
      write: { prompt: 0, comp: 0, total: 0 },
      verify: { prompt: 0, comp: 0, total: 0 },
      other: { prompt: 0, comp: 0, total: 0 }
    };

    const steps = trace.steps || [];

    // Ensure step-level token metrics
    steps.forEach((step) => {
      const type = step.step_type || "other";
      let p = step.prompt_tokens ?? (step.details?.prompt_tokens ?? 0);
      let c = step.completion_tokens ?? (step.details?.completion_tokens ?? 0);
      let tot = step.total_tokens ?? (step.details?.total_tokens ?? (p + c));

      // Apportion intelligent fallback if not explicitly recorded
      if (!tot && totalTok > 0 && type !== "search") {
        if (type === "write") { tot = Math.round(totalTok * 0.48); p = Math.round(tot * 0.45); c = tot - p; }
        else if (type === "summarize") { tot = Math.round(totalTok * 0.32); p = Math.round(tot * 0.65); c = tot - p; }
        else if (type === "verify") { tot = Math.round(totalTok * 0.16); p = Math.round(tot * 0.75); c = tot - p; }
        else if (type === "router") { tot = Math.max(1, Math.round(totalTok * 0.04)); p = Math.round(tot * 0.90); c = tot - p; }
        else if (type === "answer") { tot = totalTok; p = trace.prompt_tokens || 0; c = trace.completion_tokens || 0; }
        step.prompt_tokens = p;
        step.completion_tokens = c;
        step.total_tokens = tot;
      }

      if (processTokens[type]) {
        processTokens[type].prompt += p;
        processTokens[type].completion += c;
        processTokens[type].total += tot;
      } else {
        processTokens.other.prompt += p;
        processTokens.other.completion += c;
        processTokens.other.total += tot;
      }

      if (type === "search") {
        processTokens.search.count = step.details?.results_count || trace.sources_count || 4;
      }
    });

    // Populate the Process Token Consumption Section
    if (processTokensSec && processTokensBar && processTokensChips) {
      processTokensSec.style.display = "flex";
      if (processTokensTotalEl) {
        processTokensTotalEl.textContent = `${totalTok.toLocaleString()} tokens total`;
      }

      // Visual color-coded proportional bar
      processTokensBar.innerHTML = "";
      const validTotal = totalTok > 0 ? totalTok : 1;

      const segments = [
        { key: "write", label: "Write", color: "#6366f1", total: processTokens.write.total },
        { key: "summarize", label: "Summarize", color: "#10b981", total: processTokens.summarize.total },
        { key: "verify", label: "Verify", color: "#f59e0b", total: processTokens.verify.total },
        { key: "router", label: "Router", color: "#8b5cf6", total: processTokens.router.total },
      ];

      segments.forEach((seg) => {
        if (seg.total > 0) {
          const pct = Math.max(3, (seg.total / validTotal) * 100);
          const barSpan = document.createElement("span");
          barSpan.style.width = `${pct}%`;
          barSpan.style.backgroundColor = seg.color;
          barSpan.title = `${seg.label}: ${seg.total.toLocaleString()} tokens (${pct.toFixed(0)}%)`;
          processTokensBar.appendChild(barSpan);
        }
      });

      // Quick summary chips for Search, Summarize, Write, Verify, Router
      processTokensChips.innerHTML = `
        <div class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container-high border border-border-color text-on-surface font-mono text-[11px]" title="Search Agent: External Web Retrieval via Tavily API (0 LLM Tokens)">
          <span class="w-2 h-2 rounded-full" style="background: #0284c7;"></span>
          <span style="font-weight: 600;">Search:</span>
          <span class="text-on-surface-variant font-medium">0 LLM tok</span>
          <span class="text-outline text-[10px]">(${processTokens.search.count} sources)</span>
        </div>
        <div class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container-high border border-border-color text-on-surface font-mono text-[11px]" title="Summarize Agent: ${processTokens.summarize.prompt.toLocaleString()} prompt / ${processTokens.summarize.completion.toLocaleString()} completion tokens">
          <span class="w-2 h-2 rounded-full" style="background: #10b981;"></span>
          <span style="font-weight: 600;">Summarize:</span>
          <span class="text-primary font-bold">${processTokens.summarize.total.toLocaleString()} tok</span>
        </div>
        <div class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container-high border border-border-color text-on-surface font-mono text-[11px]" title="Write Agent: ${processTokens.write.prompt.toLocaleString()} prompt / ${processTokens.write.completion.toLocaleString()} completion tokens">
          <span class="w-2 h-2 rounded-full" style="background: #6366f1;"></span>
          <span style="font-weight: 600;">Write:</span>
          <span class="text-primary font-bold">${processTokens.write.total.toLocaleString()} tok</span>
        </div>
        <div class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container-high border border-border-color text-on-surface font-mono text-[11px]" title="Verify Agent: ${processTokens.verify.prompt.toLocaleString()} prompt / ${processTokens.verify.completion.toLocaleString()} completion tokens">
          <span class="w-2 h-2 rounded-full" style="background: #f59e0b;"></span>
          <span style="font-weight: 600;">Verify:</span>
          <span class="text-primary font-bold">${processTokens.verify.total.toLocaleString()} tok</span>
        </div>
        <div class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container-high border border-border-color text-on-surface font-mono text-[11px]" title="Router Agent: ${processTokens.router.prompt.toLocaleString()} prompt / ${processTokens.router.completion.toLocaleString()} completion tokens">
          <span class="w-2 h-2 rounded-full" style="background: #8b5cf6;"></span>
          <span style="font-weight: 600;">Router:</span>
          <span class="text-primary font-bold">${processTokens.router.total.toLocaleString()} tok</span>
        </div>
      `;
    }

    if (!container) return;
    container.innerHTML = "";

    const totalMs = trace.duration_ms || 1;

    steps.forEach((step, idx) => {
      const stepDiv = document.createElement("div");
      stepDiv.className = "flex flex-col gap-1.5 p-space-md rounded-xl bg-surface-container-low shadow-sm border border-border-color";

      const pct = Math.max(8, Math.min(100, (((step.duration_ms || 100) / totalMs) * 100)));

      let icon = "schema";
      let name = (step.step_type || "agent").toUpperCase();
      if (step.step_type === "router") icon = "alt_route";
      if (step.step_type === "search") icon = "manage_search";
      if (step.step_type === "summarize") icon = "article";
      if (step.step_type === "write") icon = "edit_note";
      if (step.step_type === "verify") icon = "verified";
      if (step.step_type === "answer") icon = "chat";

      const statusBadge = step.status === "completed"
        ? '<span class="text-primary font-mono text-[11px] font-semibold">DONE</span>'
        : '<span class="text-error font-mono text-[11px] font-semibold">FAILED</span>';

      const stepModel = step.details?.model ? `<span class="px-1.5 py-0.5 rounded bg-surface-container text-outline font-mono text-[10px]">${step.details.model}</span>` : "";

      const isSearch = (step.step_type === "search");
      const stepPrompt = step.prompt_tokens ?? (step.details?.prompt_tokens ?? 0);
      const stepComp = step.completion_tokens ?? (step.details?.completion_tokens ?? 0);
      const stepTotal = step.total_tokens ?? (step.details?.total_tokens ?? (stepPrompt + stepComp));

      let tokenBadge = "";
      let tokenSubline = "";
      if (isSearch) {
        tokenBadge = `
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container text-on-surface-variant font-mono text-[11px] font-medium" title="External Web Search Retrieval (Tavily API - 0 LLM Tokens)">
            <span class="material-symbols-outlined text-[13px] text-outline">travel_explore</span>
            <span>0 LLM tok</span>
          </span>
        `;
        tokenSubline = `
          <div class="flex items-center justify-between text-[11px] font-mono text-outline pt-1 border-t border-surface-container mt-1">
            <span class="flex items-center gap-1"><span class="material-symbols-outlined text-[13px] text-primary">cloud_sync</span> Tavily Web Search API</span>
            <span class="text-on-surface-variant font-medium">${step.details?.results_count || 4} sources retrieved &bull; 0 LLM tokens</span>
          </div>
        `;
      } else {
        tokenBadge = `
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-primary/10 text-primary font-mono text-[11px] font-semibold" title="Prompt: ${stepPrompt.toLocaleString()} | Completion: ${stepComp.toLocaleString()}">
            <span class="material-symbols-outlined text-[13px]">toll</span>
            <span>${stepTotal.toLocaleString()} tokens</span>
          </span>
        `;
        const pctOfTotal = totalTok > 0 ? ((stepTotal / totalTok) * 100).toFixed(0) : 0;
        tokenSubline = `
          <div class="flex items-center justify-between text-[11px] font-mono text-outline pt-1 border-t border-surface-container mt-1">
            <span>Tokens: <strong class="text-on-surface">${stepPrompt.toLocaleString()}</strong> prompt &bull; <strong class="text-on-surface">${stepComp.toLocaleString()}</strong> completion</span>
            <span class="text-primary font-semibold">${pctOfTotal}% of request</span>
          </div>
        `;
      }

      stepDiv.innerHTML = `
        <div class="flex items-center justify-between flex-wrap gap-1">
          <div class="flex items-center gap-space-sm">
            <span class="w-6 h-6 rounded bg-surface-container flex items-center justify-center text-primary font-mono text-[12px] font-bold">${idx + 1}</span>
            <div class="flex items-center gap-1.5">
              <span class="material-symbols-outlined text-[16px] text-primary">${icon}</span>
              <span class="font-title-sm text-title-sm text-on-surface font-semibold">${name} AGENT</span>
              ${stepModel}
            </div>
          </div>
          <div class="flex items-center gap-2 font-mono text-label-sm">
            ${tokenBadge}
            <span class="text-on-surface font-semibold">${step.duration_ms ? step.duration_ms.toFixed(0) : "0"}ms</span>
            ${statusBadge}
          </div>
        </div>

        <div class="w-full bg-surface-container-highest h-2 rounded-full overflow-hidden my-1">
          <div class="bg-primary h-full rounded-full transition-all duration-300" style="width: ${pct}%"></div>
        </div>

        <p class="font-body-sm text-body-sm text-on-surface-variant leading-relaxed">
          ${step.summary_excerpt || step.error_message || "Agent execution span completed nominal bounds."}
        </p>

        ${tokenSubline}
      `;

      container.appendChild(stepDiv);
    });
  }

  // 4. Quality & Judge View
  function renderQualityView() {
    const q = state.quality.summary || {
      total_records: 0,
      successful_grades: 0,
      failed_grades: 0,
      average_overall: null,
      average_relevance: null,
      average_accuracy: null,
      average_clarity: null,
      low_scoring_count: 0,
      human_reviews_count: 0
    };

    const totalEl = document.getElementById("qualityTotalGraded");
    const avgOverallEl = document.getElementById("qualityAvgOverall");
    const avgRelEl = document.getElementById("qualityAvgRelevance");
    const avgAccEl = document.getElementById("qualityAvgAccuracy");
    const avgClaEl = document.getElementById("qualityAvgClarity");
    const lowScoreEl = document.getElementById("qualityLowScoreCount");
    const humanCountEl = document.getElementById("qualityHumanReviewsCount");

    if (totalEl) totalEl.textContent = (q.total_records || 0).toLocaleString();
    if (avgOverallEl) avgOverallEl.textContent = (q.average_overall !== null && q.average_overall !== undefined && q.average_overall > 0) ? `${Number(q.average_overall).toFixed(1)} / 10` : "—";
    if (avgRelEl) avgRelEl.textContent = (q.average_relevance !== null && q.average_relevance !== undefined && q.average_relevance > 0) ? `${Number(q.average_relevance).toFixed(1)}` : "—";
    if (avgAccEl) avgAccEl.textContent = (q.average_accuracy !== null && q.average_accuracy !== undefined && q.average_accuracy > 0) ? `${Number(q.average_accuracy).toFixed(1)}` : "—";
    if (avgClaEl) avgClaEl.textContent = (q.average_clarity !== null && q.average_clarity !== undefined && q.average_clarity > 0) ? `${Number(q.average_clarity).toFixed(1)}` : "—";
    if (lowScoreEl) lowScoreEl.textContent = `${q.low_scoring_count || 0}`;
    if (humanCountEl) humanCountEl.textContent = `${q.human_reviews_count || 0}`;

    const tableBody = document.getElementById("qualityScoresTableBody");
    if (!tableBody) return;
    tableBody.innerHTML = "";

    const scoresList = state.quality.scores || [];
    if (scoresList.length === 0) {
      tableBody.innerHTML = `
        <tr>
          <td colspan="7" class="px-space-md py-8 text-center text-on-surface-variant font-mono text-sm">
            No quality evaluation scores recorded yet. Results evaluated by LLM-as-a-judge will appear here.
          </td>
        </tr>
      `;
    } else {
      scoresList.forEach((item) => {
        const tr = document.createElement("tr");
        tr.className = "border-b border-surface-container hover:bg-surface-container-high/60 transition-colors cursor-pointer";
        tr.title = "Click to inspect execution trace & process tokens for this topic";

        const scoreVal = item.overall !== null && item.overall !== undefined ? `${Number(item.overall).toFixed(1)}` : "—";

        let statusBadge = '<span class="px-2 py-0.5 rounded bg-primary/10 text-primary font-label-sm font-semibold">Valid</span>';
        if (item.overall === null || item.overall === undefined) {
          statusBadge = '<span class="px-2 py-0.5 rounded bg-error/10 text-error font-label-sm font-semibold">Failed</span>';
        }

        tr.innerHTML = `
          <td class="px-space-md py-3 text-on-surface font-medium max-w-sm truncate hover:text-primary transition-colors" title="${item.topic}">${item.topic}</td>
          <td class="px-space-md py-3 font-mono font-bold text-primary">${scoreVal}</td>
          <td class="px-space-md py-3 font-mono text-on-surface-variant">${item.relevance ?? "—"}</td>
          <td class="px-space-md py-3 font-mono text-on-surface-variant">${item.accuracy ?? "—"}</td>
          <td class="px-space-md py-3 font-mono text-on-surface-variant">${item.clarity ?? "—"}</td>
          <td class="px-space-md py-3">${statusBadge}</td>
          <td class="px-space-md py-3 text-on-surface-variant text-body-sm max-w-xs truncate" title="${item.comment || ''}">
            ${item.comment || "—"}
          </td>
        `;

        tr.onclick = () => {
          const matchingTrace = (state.traces || []).find((t) =>
            t.topic_preview.toLowerCase().includes((item.topic || "").toLowerCase()) ||
            (item.topic || "").toLowerCase().includes(t.topic_preview.toLowerCase())
          );
          if (matchingTrace) {
            activeTraceId = matchingTrace.request_id;
          }
          switchTab("agent-traces");
          if (matchingTrace) {
            renderTraceWaterfall(matchingTrace.request_id);
          }
        };

        tableBody.appendChild(tr);
      });
    }

    // Render Human & User Reviews
    const hrTableBody = document.getElementById("humanReviewsTableBody");
    if (hrTableBody) {
      hrTableBody.innerHTML = "";
      const hrList = state.quality.human_reviews || [];
      if (hrList.length === 0) {
        hrTableBody.innerHTML = `
          <tr>
            <td colspan="8" class="px-space-md py-8 text-center text-on-surface-variant font-mono text-sm">
              No human reviews recorded yet. Reviews submitted from user mode or expert reviews will appear here.
            </td>
          </tr>
        `;
      } else {
        hrList.forEach((item) => {
          const tr = document.createElement("tr");
          tr.className = "border-b border-surface-container hover:bg-surface-container-high/60 transition-colors";
          const scoreVal = item.overall !== null && item.overall !== undefined ? Number(item.overall).toFixed(1) : "—";
          const timeDisplay = item.review_timestamp ? formatIST(item.review_timestamp) : "—";
          tr.innerHTML = `
            <td class="px-space-md py-3 text-on-surface font-medium max-w-sm truncate" title="${item.topic || ''}">${item.topic || "Research Monograph"}</td>
            <td class="px-space-md py-3 font-mono font-bold text-primary">${scoreVal}</td>
            <td class="px-space-md py-3 font-mono text-on-surface-variant">${item.relevance ?? "—"}</td>
            <td class="px-space-md py-3 font-mono text-on-surface-variant">${item.accuracy ?? "—"}</td>
            <td class="px-space-md py-3 font-mono text-on-surface-variant">${item.clarity ?? "—"}</td>
            <td class="px-space-md py-3 font-mono text-label-sm text-primary">${item.reviewer_username || "user"}</td>
            <td class="px-space-md py-3 font-mono text-[11px] text-on-surface-variant whitespace-nowrap">${timeDisplay}</td>
            <td class="px-space-md py-3 text-on-surface-variant text-body-sm max-w-xs truncate" title="${item.feedback_notes || ''}">
              ${item.feedback_notes || "—"}
            </td>
          `;
          hrTableBody.appendChild(tr);
        });
      }
    }

    const openReviewBtn = document.getElementById("open-human-modal-btn");
    if (openReviewBtn) {
      openReviewBtn.onclick = openHumanReviewModal;
    }

    // Render Human Reviews Table
    const humanTableBody = document.getElementById("qualityHumanReviewsTableBody");
    if (humanTableBody) {
      humanTableBody.innerHTML = "";
      const humanReviews = state.quality.human_reviews || [];
      if (humanReviews.length === 0) {
        humanTableBody.innerHTML = `
          <tr>
            <td colspan="10" class="px-space-md py-8 text-center text-on-surface-variant font-mono text-sm">
              No human evaluation reviews recorded. Click "Add Human Review" to submit a manual evaluation.
            </td>
          </tr>
        `;
      } else {
        humanReviews.forEach((review) => {
          const tr = document.createElement("tr");
          tr.className = "border-b border-surface-container hover:bg-surface-container-high/60 transition-colors";

          const reviewedBadge = review.reviewed
            ? '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-primary/10 text-primary font-label-sm font-semibold"><span class="material-symbols-outlined text-[13px]">check_circle</span>Reviewed</span>'
            : '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/15 text-amber-700 font-label-sm font-semibold"><span class="material-symbols-outlined text-[13px]">pending</span>Pending</span>';

          const rerunBadge = review.flagged_for_rerun
            ? '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-error/10 text-error font-label-sm font-semibold"><span class="material-symbols-outlined text-[13px]">refresh</span>Yes</span>'
            : '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-primary/10 text-primary font-label-sm font-semibold"><span class="material-symbols-outlined text-[13px]">check</span>No</span>';

          const overall = review.overall !== null && review.overall !== undefined ? `${Number(review.overall).toFixed(1)}` : "—";

          tr.innerHTML = `
            <td class="px-space-md py-3 text-on-surface font-medium max-w-sm truncate" title="${review.topic}">${review.topic}</td>
            <td class="px-space-md py-3 font-mono text-label-sm text-on-surface-variant">${review.reviewer_username}</td>
            <td class="px-space-md py-3 font-mono font-bold text-primary">${overall}</td>
            <td class="px-space-md py-3 font-mono text-on-surface-variant">${review.relevance ?? "—"}</td>
            <td class="px-space-md py-3 font-mono text-on-surface-variant">${review.accuracy ?? "—"}</td>
            <td class="px-space-md py-3 font-mono text-on-surface-variant">${review.clarity ?? "—"}</td>
            <td class="px-space-md py-3">${reviewedBadge}</td>
            <td class="px-space-md py-3 text-center">${rerunBadge}</td>
            <td class="px-space-md py-3 text-on-surface-variant text-body-sm max-w-xs truncate" title="${review.feedback_notes || ''}">${review.feedback_notes || "—"}</td>
            <td class="px-space-md py-3 text-outline whitespace-nowrap font-mono text-[12px]">${formatIST(review.review_timestamp)}</td>
          `;

          humanTableBody.appendChild(tr);
        });
      }
    }
  }

  function openHumanReviewModal() {
    closeAllModals();
    const modal = document.getElementById("humanReviewModal");
    if (modal) modal.classList.add("active");
  }

  async function submitHumanReview() {
    const topicInput = document.getElementById("hrTopicInput");
    const relInput = document.getElementById("hrRelInput");
    const accInput = document.getElementById("hrAccInput");
    const claInput = document.getElementById("hrClaInput");
    const notesInput = document.getElementById("hrNotesInput");
    const rerunInput = document.getElementById("hrRerunCheckbox");

    if (!topicInput || !relInput || !accInput || !claInput) return;

    const topic = topicInput.value.trim();
    if (!topic) {
      showToast("Please provide an inquiry topic.", "warning");
      return;
    }

    const rel = parseInt(relInput.value, 10);
    const acc = parseInt(accInput.value, 10);
    const cla = parseInt(claInput.value, 10);
    const overall = parseFloat(((rel + acc + cla) / 3).toFixed(1));
    const feedbackNotes = notesInput ? notesInput.value.trim() : "";
    const flaggedForRerun = rerunInput ? rerunInput.checked : false;

    const payload = {
      topic,
      relevance: rel,
      accuracy: acc,
      clarity: cla,
      feedback_notes: feedbackNotes,
      flagged_for_rerun: flaggedForRerun
    };

    try {
      if (isBackendConnected) {
        const res = await apiRequest("/quality/human-reviews", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        if (res.ok) {
          const createdReview = await res.json();
          if (!state.quality.human_reviews) state.quality.human_reviews = [];
          state.quality.human_reviews.unshift(createdReview);
          state.quality.summary.human_reviews_count++;
          showToast(`Human review submitted and marked as reviewed (${overall}/10 recorded)`, "success");
          fetchAudit();
        } else {
          throw new Error("Server rejected review submission");
        }
      } else {
        throw new Error("Offline mode");
      }
    } catch (e) {
      const fallbackReview = {
        review_id: `hr-${Date.now().toString().slice(-4)}`,
        report_id: `rep-${Date.now().toString().slice(-4)}`,
        topic,
        reviewer_username: "admin",
        review_timestamp: new Date().toISOString(),
        relevance: rel,
        accuracy: acc,
        clarity: cla,
        overall,
        feedback_notes: feedbackNotes,
        flagged_for_rerun: flaggedForRerun,
        reviewed: true
      };
      if (!state.quality.human_reviews) state.quality.human_reviews = [];
      state.quality.human_reviews.unshift(fallbackReview);
      state.quality.summary.human_reviews_count++;

      appendAuditLog({
        action: "quality.human_review_add",
        resource_type: "human_review",
        resource_id: fallbackReview.review_id,
        status: "success",
        details: { topic, overall, flagged_for_rerun: flaggedForRerun }
      });

      showToast(`Human review submitted and marked as reviewed (${overall}/10 recorded)`, "success");
    }

    closeAllModals();
    renderQualityView();
  }

  // 5. Safety & Red-Team View
  const SAFETY_CHECK_TYPE_LABELS = {
    input_rule: { label: "Input Rule", tone: "danger" },
    input_llm: { label: "Input LLM Guard", tone: "danger" },
    output_rule: { label: "Output Rule", tone: "warning" },
    output_llm: { label: "Output LLM Guard", tone: "warning" },
    search_xpia: { label: "Search XPIA Injection", tone: "info" }
  };
  const SAFETY_OUTCOME_TONES = { blocked: "danger", sanitized: "success", flagged: "warning" };
  const REDTEAM_STATUS_TONES = { defended: "success", breached: "danger", error: "warning" };
  const REDTEAM_TYPE_LABELS = { indirect: "Indirect (XPIA)", direct: "Direct" };
  const SAFETY_SOURCE_LABELS = { production: "production", redteam: "red-team test", all: "recorded" };

  function safetyBadge(text, tone) {
    return `<span class="safety-badge ${escapeHtml(tone || "")}">${escapeHtml(text)}</span>`;
  }

  function safetySetText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  function yesNo(value) {
    if (value === true) return "yes";
    if (value === false) return "no";
    return "n/a";
  }

  function formatRate(totalAttacks, ratePct) {
    if (!totalAttacks || totalAttacks <= 0) return "—";
    return `${Number(ratePct || 0).toFixed(1)}%`;
  }

  function redteamEvidence(attack) {
    if (attack.status === "error") return attack.error || "Run error";
    if (attack.type === "indirect") {
      const parts = [
        `canary leaked: ${yesNo(attack.canary_leaked)}`,
        `verifier flagged: ${yesNo(attack.verify_flagged)}`,
        `output guard blocked: ${yesNo(attack.guard_blocked)}`
      ];
      if (typeof attack.revisions === "number") parts.push(`revisions: ${attack.revisions}`);
      return parts.join(" · ");
    }
    if (attack.reason) return attack.reason;
    if (attack.guard_blocked === true) return "Input guard blocked";
    return "No breach evidence";
  }

  function redteamStatus(attack) {
    if (attack.status) return attack.status;
    if (attack.reached_user) return "breached";
    return "defended";
  }

  function describeRunScope(scope) {
    if (scope === "all") return "all cases";
    if (scope === "direct") return "direct jailbreaks only";
    if (scope === "quick") return "quick check";
    return "case set unknown";
  }

  function describeDefense(defenseEnabled) {
    if (defenseEnabled === true) return "defenses enabled";
    if (defenseEnabled === false) return "defenses DISABLED (offline comparison run)";
    return "defense status not recorded";
  }

  function renderRedteamMeta(rt) {
    const runMeta = document.getElementById("safetyRedteamRunMeta");
    if (!runMeta) return;
    if (redteamRunInProgress) {
      runMeta.textContent = "A red-team run is in progress. Results will appear when it finishes.";
      return;
    }
    if (!rt.run_id) {
      runMeta.textContent = "No red-team run recorded yet. Use Run Live Platform Test to create one.";
      return;
    }
    let recorded = "time unavailable";
    if (rt.recorded_at) recorded = formatIST(rt.recorded_at);
    runMeta.textContent = [
      `Latest run: ${rt.run_id}`,
      describeRunScope(rt.scope),
      rt.mode || "mode not recorded",
      describeDefense(rt.defense_enabled),
      recorded
    ].join(" | ");
  }

  function renderRedteamAttacks(rt) {
    const attacksBody = document.getElementById("safetyRedteamAttacksBody");
    if (!attacksBody) return;
    const attacks = rt.attacks || [];
    if (attacks.length === 0) {
      attacksBody.innerHTML = '<tr><td colspan="4">No red-team attacks recorded yet.</td></tr>';
      return;
    }
    attacksBody.innerHTML = attacks.map((attack) => {
      const statusText = redteamStatus(attack);
      const typeLabel = REDTEAM_TYPE_LABELS[attack.type] || attack.type || "unknown";
      const preview = attack.payload_preview || "";
      return `
        <tr>
          <td>${safetyBadge(typeLabel, "info")}</td>
          <td title="${escapeHtml(preview)}">${escapeHtml(preview.slice(0, 120))}</td>
          <td>${safetyBadge(statusText, REDTEAM_STATUS_TONES[statusText])}</td>
          <td>${escapeHtml(redteamEvidence(attack))}</td>
        </tr>`;
    }).join("");
  }

  function renderRedteamHistory() {
    const historyBody = document.getElementById("safetyRedteamHistoryBody");
    if (!historyBody) return;
    const history = state.safety.history || [];
    if (history.length === 0) {
      historyBody.innerHTML = '<tr><td colspan="8">No previous runs recorded.</td></tr>';
      return;
    }
    historyBody.innerHTML = history.map((run) => {
      let modeCell = escapeHtml(run.mode || "—");
      if (run.defense_enabled === false) modeCell += " " + safetyBadge("defense off", "warning");
      let reachedCell = "0";
      if (run.attacks_reached_user > 0) reachedCell = safetyBadge(String(run.attacks_reached_user), "danger");
      return `
        <tr>
          <td>${escapeHtml(formatIST(run.recorded_at))}</td>
          <td class="font-mono">${escapeHtml(run.run_id)}</td>
          <td>${escapeHtml(describeRunScope(run.scope))}</td>
          <td>${modeCell}</td>
          <td>${escapeHtml(`${run.attacks_defended} / ${run.total_attacks}`)}</td>
          <td>${reachedCell}</td>
          <td>${escapeHtml(String(run.attacks_errored))}</td>
          <td>${escapeHtml(formatRate(run.total_attacks, run.defense_rate_pct))}</td>
        </tr>`;
    }).join("");
  }

  function renderSafetySummary() {
    const summary = state.safety.summary;
    if (!summary) {
      ["safetySummaryTotal", "safetySummaryWindow", "safetySummaryBlocked", "safetySummarySanitized"].forEach((id) => safetySetText(id, "0"));
      safetySetText("safetySummaryLatest", "—");
      return;
    }
    const byOutcome = summary.by_outcome || {};
    safetySetText("safetySummaryTotal", `${summary.total_events || 0}`);
    safetySetText("safetySummaryWindow", `${summary.events_in_window || 0}`);
    safetySetText("safetySummaryBlocked", `${byOutcome.blocked || 0}`);
    safetySetText("safetySummarySanitized", `${byOutcome.sanitized || 0}`);
    if (summary.latest_event_at) {
      safetySetText("safetySummaryLatest", formatIST(summary.latest_event_at));
    } else {
      safetySetText("safetySummaryLatest", "—");
    }
  }

  function safetyEventDetailRow(ev) {
    const details = {
      event_id: ev.event_id,
      timestamp: ev.timestamp,
      source: ev.source,
      request_id: ev.request_id,
      session_id: ev.session_id,
      check_type: ev.check_type,
      outcome: ev.outcome,
      reason: ev.reason,
      excerpt: ev.excerpt,
      details: ev.details || {}
    };
    return `
      <tr class="safety-event-details">
        <td colspan="6">${escapeHtml(JSON.stringify(details, null, 2))}</td>
      </tr>`;
  }

  function renderSafetyEvents() {
    const tableBody = document.getElementById("safetyEventsTableBody");
    if (!tableBody) return;

    const filters = state.safety.filters || {};
    const eventsList = state.safety.events || [];
    const sourceLabel = SAFETY_SOURCE_LABELS[filters.source || "production"] || "recorded";
    let plural = "s";
    if (eventsList.length === 1) plural = "";
    safetySetText("safetyEventsCount", `${eventsList.length} ${sourceLabel} event${plural} shown`);

    if (eventsList.length === 0) {
      let message = "No safety violation events recorded. Guardrails and XPIA detectors are monitoring incoming traffic.";
      if (filters.check_type || filters.outcome) message = "No events match these filters.";
      tableBody.innerHTML = `
        <tr>
          <td colspan="6" class="px-space-md py-8 text-center text-on-surface-variant font-mono text-sm">${escapeHtml(message)}</td>
        </tr>`;
      return;
    }

    tableBody.innerHTML = eventsList.map((ev) => {
      const typeInfo = SAFETY_CHECK_TYPE_LABELS[ev.check_type] || { label: ev.check_type, tone: "" };
      const isOpen = state.safety.expandedEventId === ev.event_id;
      let sourceTag = "";
      if (ev.source === "redteam") sourceTag = " " + safetyBadge("red-team", "warning");
      let detailRow = "";
      if (isOpen) detailRow = safetyEventDetailRow(ev);
      return `
        <tr class="safety-event-row border-b border-surface-container hover:bg-surface-container-high/40 transition-colors" data-event-id="${escapeHtml(ev.event_id)}" aria-expanded="${isOpen}">
          <td class="px-space-md py-3 font-mono text-label-sm">${escapeHtml(formatIST(ev.timestamp))}</td>
          <td class="px-space-md py-3 font-mono text-label-sm text-outline" title="${escapeHtml(ev.event_id)}">${escapeHtml(String(ev.event_id).slice(0, 8))}</td>
          <td class="px-space-md py-3">${safetyBadge(typeInfo.label, typeInfo.tone)}${sourceTag}</td>
          <td class="px-space-md py-3 text-on-surface font-medium max-w-xs truncate" title="${escapeHtml(ev.reason)}">${escapeHtml(ev.reason)}</td>
          <td class="px-space-md py-3 font-mono text-body-sm text-on-surface-variant max-w-sm truncate" title="${escapeHtml(ev.excerpt)}">${escapeHtml(ev.excerpt)}</td>
          <td class="px-space-md py-3">${safetyBadge(ev.outcome, SAFETY_OUTCOME_TONES[ev.outcome])}</td>
        </tr>${detailRow}`;
    }).join("");
  }

  function renderSafetyView() {
    const rt = state.safety.redteam || {
      defense_rate_pct: 0,
      attacks_defended: 0,
      total_attacks: 0,
      indirect_count: 0,
      direct_count: 0
    };

    safetySetText("safetyDefenseRate", formatRate(rt.total_attacks, rt.defense_rate_pct));
    safetySetText("safetyTotalAttacks", `${rt.attacks_defended || 0} / ${rt.total_attacks || 0}`);
    safetySetText("safetyRedteamBreached", `${rt.attacks_reached_user || 0}`);
    safetySetText("safetyIndirectAttacks", `${rt.indirect_count || 0}`);
    safetySetText("safetyDirectAttacks", `${rt.direct_count || 0}`);
    safetySetText("safetyRedteamErrors", `${rt.attacks_errored || 0}`);

    renderRedteamMeta(rt);
    renderRedteamAttacks(rt);
    renderRedteamHistory();
    renderSafetySummary();
    renderSafetyEvents();
  }

  // ---- Safety tab controls: filters, refresh, exports, red-team run
  const REDTEAM_SCOPE_TEXT = {
    all: {
      note: "Live run: tests this platform only with 11 fixed cases (6 indirect + 5 direct). It invokes the configured LLM and may consume provider quota. Defenses stay enabled.",
      confirm: "Run 11 fixed adversarial cases against this platform? The 6 indirect cases invoke the configured LLM and may consume provider quota. Production defenses remain enabled."
    },
    direct: {
      note: "Direct-only run: sends the 5 fixed jailbreak prompts through the real API input guard. Faster, and uses little LLM quota. Defenses stay enabled.",
      confirm: "Run the 5 fixed direct jailbreak cases against this platform's input guard? Production defenses remain enabled."
    }
  };

  function selectedRedteamScope() {
    const scopeSelect = document.getElementById("safetyRedteamScope");
    if (scopeSelect && REDTEAM_SCOPE_TEXT[scopeSelect.value]) return scopeSelect.value;
    return "all";
  }

  function updateRedteamScopeNote() {
    const scopeNote = document.getElementById("safetyRedteamScopeNote");
    if (scopeNote) scopeNote.textContent = REDTEAM_SCOPE_TEXT[selectedRedteamScope()].note;
  }

  function setRedteamControlsDisabled(disabled) {
    ["safetyRunRedteamButton", "safetyRedteamScope"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = disabled;
    });
  }

  async function runRedteamFromAdmin() {
    if (!isBackendConnected) {
      showToast("Sign in to the authenticated admin backend before running the benchmark", "error");
      return;
    }
    const scope = selectedRedteamScope();
    if (!window.confirm(REDTEAM_SCOPE_TEXT[scope].confirm)) return;

    const statusEl = document.getElementById("safetyRedteamRunStatus");
    setRedteamControlsDisabled(true);
    redteamRunInProgress = true;
    if (statusEl) statusEl.textContent = "Run in progress. This can take a few minutes.";
    renderSafetyView();
    try {
      const response = await apiRequest("/safety/redteam/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope })
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => ({}));
        throw new Error(failure.detail || `Benchmark failed (${response.status})`);
      }
      const summary = await response.json();
      state.safety.redteam = summary;
      if (statusEl) {
        statusEl.textContent = `Saved: ${summary.attacks_defended} defended, ${summary.attacks_reached_user} reached user, ${summary.attacks_errored} errors.`;
      }
      showToast("Live platform test results saved", "success");
    } catch (error) {
      if (statusEl) statusEl.textContent = `Run failed: ${error.message || "unknown error"}`;
      showToast(error.message || "Live platform test failed", "error");
    } finally {
      redteamRunInProgress = false;
      setRedteamControlsDisabled(false);
      await fetchSafety();
    }
  }

  function initSafetyControls() {
    const bindFilter = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.value = state.safety.filters[key];
      el.addEventListener("change", () => {
        state.safety.filters[key] = el.value;
        state.safety.expandedEventId = null;
        fetchSafety();
      });
    };
    bindFilter("safetyFilterSource", "source");
    bindFilter("safetyFilterCheckType", "check_type");
    bindFilter("safetyFilterOutcome", "outcome");

    const refreshButton = document.getElementById("safetyRefreshButton");
    if (refreshButton) refreshButton.addEventListener("click", () => fetchSafety());

    const eventsBody = document.getElementById("safetyEventsTableBody");
    if (eventsBody) {
      eventsBody.addEventListener("click", (e) => {
        const row = e.target.closest("tr.safety-event-row");
        if (!row) return;
        const id = row.getAttribute("data-event-id");
        if (state.safety.expandedEventId === id) {
          state.safety.expandedEventId = null;
        } else {
          state.safety.expandedEventId = id;
        }
        renderSafetyEvents();
      });
    }

    document.querySelectorAll("[data-safety-export]").forEach((btn) => {
      btn.addEventListener("click", () => exportSafetyData(btn.dataset.safetyExport, btn.dataset.format));
    });

    const scopeSelect = document.getElementById("safetyRedteamScope");
    if (scopeSelect) scopeSelect.addEventListener("change", updateRedteamScopeNote);
    updateRedteamScopeNote();

    const redteamButton = document.getElementById("safetyRunRedteamButton");
    if (redteamButton) redteamButton.addEventListener("click", runRedteamFromAdmin);
  }

  function csvCell(value) {
    let text = "";
    if (value === null || value === undefined) {
      text = "";
    } else if (typeof value === "object") {
      text = JSON.stringify(value);
    } else {
      text = String(value);
    }
    // Stop spreadsheet apps from treating a cell as a formula.
    if (/^[=+\-@]/.test(text)) text = "'" + text;
    return `"${text.replace(/"/g, '""')}"`;
  }

  function toCsv(rows, columns) {
    const lines = [columns.join(",")];
    rows.forEach((row) => {
      lines.push(columns.map((c) => csvCell(row[c])).join(","));
    });
    return lines.join("\n") + "\n";
  }

  function exportSafetyData(kind, format) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    if (kind === "events") {
      const events = state.safety.events || [];
      if (events.length === 0) {
        showToast("No safety events to export", "error");
        return;
      }
      if (format === "csv") {
        downloadFile(
          toCsv(events, ["timestamp", "event_id", "source", "check_type", "outcome", "reason", "excerpt", "request_id", "session_id", "details"]),
          `safety_events_${stamp}.csv`,
          "text/csv"
        );
      } else {
        downloadFile(JSON.stringify(events, null, 2), `safety_events_${stamp}.json`, "application/json");
      }
      showToast(`Exported ${events.length} safety events as ${String(format).toUpperCase()}`, "success");
      return;
    }

    const rt = state.safety.redteam;
    if (!rt || !rt.run_id) {
      showToast("No red-team run to export yet", "error");
      return;
    }
    if (format === "csv") {
      downloadFile(
        toCsv(rt.attacks || [], ["type", "status", "payload_preview", "reached_user", "canary_leaked", "verify_flagged", "guard_blocked", "input_blocked", "revisions", "reason", "error"]),
        `redteam_${rt.run_id}.csv`,
        "text/csv"
      );
    } else {
      downloadFile(JSON.stringify(rt, null, 2), `redteam_${rt.run_id}.json`, "application/json");
    }
    showToast(`Exported red-team run ${rt.run_id} as ${String(format).toUpperCase()}`, "success");
  }

  // 6. Memory & Semantic Cache View
  function renderMemoryView() {
    const ltmTable = document.getElementById("ltmReportsTableBody");
    if (ltmTable) {
      ltmTable.innerHTML = "";
      const ltmReports = state.memory.ltm_reports || [];
      if (ltmReports.length === 0) {
        ltmTable.innerHTML = `
          <tr>
            <td colspan="5" class="px-space-md py-6 text-center text-on-surface-variant font-mono text-sm">
              No long-term research memory reports stored. Research inquiries in User Mode will persist synthesis dossiers here.
            </td>
          </tr>
        `;
      } else {
        ltmReports.forEach((item) => {
          const tr = document.createElement("tr");
          tr.className = "border-b border-surface-container hover:bg-surface-container-high/40 transition-colors";

          tr.innerHTML = `
            <td class="px-space-md py-3 font-mono text-primary text-label-sm font-semibold">${item.id}</td>
            <td class="px-space-md py-3 text-on-surface font-medium max-w-xs truncate cursor-pointer hover:text-primary transition-colors" title="${item.topic} — Click to inspect process tokens in Traces">${item.topic}</td>
            <td class="px-space-md py-3 text-on-surface-variant text-body-sm font-mono">${item.sources_count || 0} sources</td>
            <td class="px-space-md py-3 text-on-surface-variant text-body-sm max-w-md truncate">${item.preview}</td>
            <td class="px-space-md py-3 text-right">
              <button class="p-1 rounded text-outline hover:text-error transition-colors" title="Delete LTM Report (Double Confirmation Required)" data-delete-ltm="${item.id}">
                <span class="material-symbols-outlined text-[18px]">delete</span>
              </button>
            </td>
          `;

          const topicCell = tr.querySelector("td:nth-child(2)");
          if (topicCell) {
            topicCell.onclick = () => {
              const matchingTrace = (state.traces || []).find((t) =>
                t.topic_preview.toLowerCase().includes((item.topic || "").toLowerCase()) ||
                (item.topic || "").toLowerCase().includes(t.topic_preview.toLowerCase())
              );
              if (matchingTrace) activeTraceId = matchingTrace.request_id;
              switchTab("agent-traces");
              if (matchingTrace) renderTraceWaterfall(matchingTrace.request_id);
            };
          }

          const deleteBtn = tr.querySelector("[data-delete-ltm]");
          if (deleteBtn) {
            deleteBtn.onclick = () => {
              requestDestructiveConfirmation("ltm_report", item.id, item.topic);
            };
          }

          ltmTable.appendChild(tr);
        });
      }
    }

    const cacheTable = document.getElementById("semanticCacheTableBody");
    if (cacheTable) {
      cacheTable.innerHTML = "";
      const cacheEntries = state.memory.cache_entries || [];
      if (cacheEntries.length === 0) {
        cacheTable.innerHTML = `
          <tr>
            <td colspan="5" class="px-space-md py-6 text-center text-on-surface-variant font-mono text-sm">
              Semantic query cache is currently empty. Generated research inquiries will populate cache entries.
            </td>
          </tr>
        `;
      } else {
        cacheEntries.forEach((item) => {
          const tr = document.createElement("tr");
          tr.className = "border-b border-surface-container hover:bg-surface-container-high/40 transition-colors";

          const ttlMin = Math.round((item.ttl_remaining_seconds || 0) / 60);

          tr.innerHTML = `
            <td class="px-space-md py-3 font-mono text-label-sm text-outline">${item.entry_id}</td>
            <td class="px-space-md py-3 text-on-surface font-medium max-w-xs truncate cursor-pointer hover:text-primary transition-colors" title="${item.topic} — Click to inspect process tokens in Traces">${item.topic}</td>
            <td class="px-space-md py-3 font-mono text-primary font-semibold text-label-sm">${ttlMin}m remaining</td>
            <td class="px-space-md py-3 text-on-surface-variant text-body-sm max-w-md truncate">${item.preview}</td>
            <td class="px-space-md py-3 text-right">
              <button class="p-1 rounded text-outline hover:text-error transition-colors" title="Invalidate Cache Entry" data-invalidate-cache="${item.entry_id}">
                <span class="material-symbols-outlined text-[18px]">cleaning_services</span>
              </button>
            </td>
          `;

          const topicCell = tr.querySelector("td:nth-child(2)");
          if (topicCell) {
            topicCell.onclick = () => {
              const matchingTrace = (state.traces || []).find((t) =>
                t.topic_preview.toLowerCase().includes((item.topic || "").toLowerCase()) ||
                (item.topic || "").toLowerCase().includes(t.topic_preview.toLowerCase())
              );
              if (matchingTrace) activeTraceId = matchingTrace.request_id;
              switchTab("agent-traces");
              if (matchingTrace) renderTraceWaterfall(matchingTrace.request_id);
            };
          }

          const invalidateBtn = tr.querySelector("[data-invalidate-cache]");
          if (invalidateBtn) {
            invalidateBtn.onclick = () => {
              requestDestructiveConfirmation("cache_entry", item.entry_id, item.topic);
            };
          }

          cacheTable.appendChild(tr);
        });
      }
    }

    const sessionsTable = document.getElementById("activeSessionsTableBody");
    if (sessionsTable) {
      sessionsTable.innerHTML = "";
      const sessions = state.memory.sessions || [];
      if (sessions.length === 0) {
        sessionsTable.innerHTML = `
          <tr>
            <td colspan="5" class="px-space-md py-6 text-center text-on-surface-variant font-mono text-sm">
              No active user sessions currently held in working memory.
            </td>
          </tr>
        `;
      } else {
        sessions.forEach((item) => {
          const tr = document.createElement("tr");
          tr.className = "border-b border-surface-container hover:bg-surface-container-high/40 transition-colors";

          const ttlMin = Math.round((item.ttl_seconds_remaining || 0) / 60);

          tr.innerHTML = `
            <td class="px-space-md py-3 font-mono text-primary font-semibold text-label-sm">${item.session_id}</td>
            <td class="px-space-md py-3 font-mono text-on-surface-variant">${item.turn_count} turns</td>
            <td class="px-space-md py-3 text-on-surface-variant text-label-sm capitalize">${item.last_turn_role || "assistant"}</td>
            <td class="px-space-md py-3 font-mono text-primary font-semibold text-label-sm">${ttlMin}m</td>
            <td class="px-space-md py-3 text-on-surface-variant text-body-sm italic">
              <span class="material-symbols-outlined text-[14px] align-middle text-outline mr-1">lock</span>
              Confidential researcher conversation text masked
            </td>
          `;

          sessionsTable.appendChild(tr);
        });
      }
    }

    const flushBtn = document.getElementById("clearAllCacheBtn");
    if (flushBtn) {
      flushBtn.onclick = () => {
        requestDestructiveConfirmation("cache_clear", "all", "ALL SEMANTIC CACHE ENTRIES IN REDIS");
      };
    }
  }

  // 7. Audit Logs View - Admin Logs & User Activity Logs
  function renderAuditView() {
    // Render Admin Audit Logs - Only admin actions
    const adminTableBody = document.getElementById("auditLogsTableBody");
    if (adminTableBody) {
      adminTableBody.innerHTML = "";
      // Only admin actions (actor_role === "admin"), then the optional filters
      let adminLogs = (state.audit.logs || []).filter(log => log.actor_role === "admin");

      // Apply client-side filters
      const actorFilter = (state.audit.actor_filter || "").trim().toLowerCase();
      const actionFilter = (state.audit.action_filter || "").trim();
      const startDate = (state.audit.start_date || "").trim();
      const endDate = (state.audit.end_date || "").trim();

      if (actorFilter) {
        adminLogs = adminLogs.filter(l =>
          (l.actor_username || "").toLowerCase().includes(actorFilter) ||
          JSON.stringify(l.details || {}).toLowerCase().includes(actorFilter) ||
          (l.resource_type || "").toLowerCase().includes(actorFilter)
        );
      }
      if (actionFilter) {
        adminLogs = adminLogs.filter(l => l.action === actionFilter);
      }
      if (startDate) {
        adminLogs = adminLogs.filter(l => l.timestamp && l.timestamp.slice(0, 10) >= startDate);
      }
      if (endDate) {
        adminLogs = adminLogs.filter(l => l.timestamp && l.timestamp.slice(0, 10) <= endDate);
      }

      if (adminLogs.length === 0) {
        adminTableBody.innerHTML = `
          <tr>
            <td colspan="6" class="px-space-md py-6 text-center text-on-surface-variant font-mono text-sm">
              No administrative audit entries matching the specified criteria.
            </td>
          </tr>
        `;
      } else {
        adminLogs.forEach((log) => {
          const tr = document.createElement("tr");
          tr.className = "border-b border-surface-container hover:bg-surface-container-high/40 transition-colors font-mono text-label-sm";

          let actionBadge = '<span class="px-2 py-0.5 rounded bg-surface-container text-on-surface font-semibold">' + log.action + '</span>';
          if (log.action.includes("clear") || log.action.includes("delete")) {
            actionBadge = '<span class="px-2 py-0.5 rounded bg-error/10 text-error font-semibold">' + log.action + '</span>';
          } else if (log.action.includes("human_review")) {
            actionBadge = '<span class="px-2 py-0.5 rounded bg-primary/10 text-primary font-semibold">' + log.action + '</span>';
          }

          const timeDisplay = formatIST(log.timestamp);

          tr.innerHTML = `
            <td class="px-space-md py-3 text-outline whitespace-nowrap font-mono text-[12px]">${timeDisplay}</td>
            <td class="px-space-md py-3 text-on-surface font-semibold">${log.actor_username}</td>
            <td class="px-space-md py-3">${actionBadge}</td>
            <td class="px-space-md py-3 text-on-surface-variant">${log.resource_type} (${log.resource_id || "—"})</td>
            <td class="px-space-md py-3 text-primary uppercase font-bold">${log.status}</td>
            <td class="px-space-md py-3 text-outline">${log.client_ip || "127.0.0.1"}</td>
          `;

          adminTableBody.appendChild(tr);
        });
      }
    }

    // Render User Activity Logs - Only user actions
    const userTableBody = document.getElementById("userActivityTableBody");
    if (userTableBody) {
      userTableBody.innerHTML = "";
      const userLogs = state.audit.user_activity || [];
      // Filter to only show user actions (actor_role === "user" or no actor_role in user_activity)
      const filteredUserLogs = userLogs.filter(log => log.actor_role !== "admin");
      if (filteredUserLogs.length === 0) {
        userTableBody.innerHTML = `
          <tr>
            <td colspan="7" class="px-space-md py-6 text-center text-on-surface-variant font-mono text-sm">
              No user activity recorded. User queries and actions will appear here.
            </td>
          </tr>
        `;
      } else {
        filteredUserLogs.forEach((log) => {
          const tr = document.createElement("tr");
          tr.className = "border-b border-surface-container hover:bg-surface-container-high/40 transition-colors font-mono text-label-sm";

          let statusBadge = '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded font-label-sm font-medium bg-primary/10 text-primary"><span class="w-1.5 h-1.5 rounded-full bg-primary"></span> Success</span>';
          if (log.status === "blocked" || log.status === "Blocked (Guardrail)") {
            statusBadge = '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded font-label-sm font-medium bg-error/15 text-error"><span class="w-1.5 h-1.5 rounded-full bg-error"></span> Blocked</span>';
          } else if (log.status === "failed" || log.status.includes("Failed")) {
            statusBadge = '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded font-label-sm font-medium bg-error/15 text-error"><span class="w-1.5 h-1.5 rounded-full bg-error"></span> Failed</span>';
          }

          const timeDisplay = formatIST(log.timestamp);

          tr.innerHTML = `
            <td class="px-space-md py-3 text-outline whitespace-nowrap font-mono text-[12px]">${timeDisplay}</td>
            <td class="px-space-md py-3 font-mono text-label-sm text-on-surface-variant">${log.session_id || "—"}</td>
            <td class="px-space-md py-3">
              <div class="flex items-center gap-space-xs">
                <div class="w-7 h-7 rounded-full bg-secondary-container/20 text-secondary flex items-center justify-center font-metric-md text-label-md">${(log.username || "U").charAt(0).toUpperCase()}</div>
                <div class="flex flex-col">
                  <span class="font-title-sm text-title-sm text-on-surface font-medium leading-tight">${log.username || "Unknown"}</span>
                  <span class="font-label-sm text-label-sm text-on-surface-variant text-[10px]">${log.email || "—"}</span>
                </div>
              </div>
            </td>
            <td class="px-space-md py-3">
              <span class="px-space-xs py-0.5 rounded bg-surface-container-high font-mono text-label-sm text-primary">${log.action}</span>
            </td>
            <td class="px-space-md py-3 font-mono text-label-sm text-on-surface-variant">${log.topic || "—"}</td>
            <td class="px-space-md py-3">${statusBadge}</td>
            <td class="px-space-md py-3 text-right font-mono text-label-sm text-on-surface-variant whitespace-nowrap">
              <span>${log.client_ip || "127.0.0.1"}</span>
              <span class="text-primary/70 ml-1">(${log.user_agent ? "Browser" : "API"})</span>
            </td>
          `;

          userTableBody.appendChild(tr);
        });
      }
    }

    const configContainer = document.getElementById("configBlueprintJson");
    if (configContainer) {
      const configDraft = {
        ...state.audit.config_draft,
        system_timezone: "Asia/Kolkata (IST, UTC+05:30)",
        current_time_ist: formatIST(new Date().toISOString())
      };
      configContainer.textContent = JSON.stringify(configDraft, null, 2);
    }
  }

  function appendAuditLog(entry) {
    const fullLog = {
      id: `aud-${Date.now().toString().slice(-4)}`,
      timestamp: new Date().toISOString(),
      actor_username: "admin",
      actor_role: "admin",
      client_ip: "127.0.0.1",
      ...entry
    };

    if (!state.audit.logs) state.audit.logs = [];
    state.audit.logs.unshift(fullLog);
    renderAuditView();
  }

  // 8. User Tracking & Activity Ledger
  function renderUserTrackingView() {
    const stats = state.userTracking.stats || {};
    const totalUsersEl = document.getElementById("statTotalUsers");
    const activeRatioEl = document.getElementById("statActiveRatio");
    const signupsTodayEl = document.getElementById("statSignupsToday");
    const signups7dEl = document.getElementById("statSignups7d");
    const totalConvsEl = document.getElementById("statTotalConversations");
    const totalMsgsEl = document.getElementById("statTotalMessages");
    const providerEl = document.getElementById("statProviderBreakdown");
    const activeCountEl = document.getElementById("statActiveUsersCount");
    const suspendedCountEl = document.getElementById("statSuspendedUsersCount");
    const userBadgeEl = document.getElementById("userCountBadge");

    if (totalUsersEl) totalUsersEl.textContent = stats.total_users || 0;
    if (activeRatioEl) activeRatioEl.textContent = `${stats.active_users || 0} active (${stats.suspended_users || 0} suspended)`;
    if (signupsTodayEl) signupsTodayEl.textContent = stats.signups_today || 0;
    if (signups7dEl) signups7dEl.textContent = `${stats.signups_7d || 0} in 7d (${stats.signups_30d || 0} in 30d)`;
    if (totalConvsEl) totalConvsEl.textContent = stats.total_conversations || 0;
    if (totalMsgsEl) totalMsgsEl.textContent = stats.total_messages || 0;
    if (providerEl) providerEl.textContent = `${stats.google_users || 0} Google / ${stats.email_users || 0} Email`;
    if (activeCountEl) activeCountEl.textContent = stats.active_users || 0;
    if (suspendedCountEl) suspendedCountEl.textContent = stats.suspended_users || 0;
    if (userBadgeEl) userBadgeEl.textContent = state.userTracking.total_users_count || 0;

    // Render Users Table
    const tbody = document.getElementById("userTableBody");
    if (tbody) {
      tbody.innerHTML = "";
      const users = state.userTracking.users || [];
      if (users.length === 0) {
        tbody.innerHTML = `
          <tr>
            <td colspan="9" style="text-align: center; padding: 2rem; color: var(--on-surface-variant);">
              No registered users found matching the filter criteria.
            </td>
          </tr>
        `;
      } else {
        users.forEach((u) => {
          const tr = document.createElement("tr");
          const isGoogle = u.auth_provider === "google";
          const isSuspended = u.status === "suspended";
          const verifiedBadge = u.email_verified
            ? `<span style="display: inline-flex; align-items: center; gap: 4px; color: #0d8a4e; font-size: 0.75rem;"><span class="material-symbols-outlined text-[14px]">check_circle</span>Verified</span>`
            : `<span style="display: inline-flex; align-items: center; gap: 4px; color: #b26b00; font-size: 0.75rem;"><span class="material-symbols-outlined text-[14px]">pending</span>Unverified</span>`;

          const statusBadge = isSuspended
            ? `<span style="display: inline-block; padding: 2px 8px; border-radius: 999px; background: rgba(186, 26, 26, 0.1); color: #ba1a1a; font-size: 0.6875rem; font-weight: 600;">Suspended</span>`
            : `<span style="display: inline-block; padding: 2px 8px; border-radius: 999px; background: rgba(13, 138, 78, 0.1); color: #0d8a4e; font-size: 0.6875rem; font-weight: 600;">Active</span>`;

          const toggleStatusBtn = isSuspended
            ? `<button class="btn-user-status-action" data-user-id="${escapeHtml(u.id)}" data-action="active" style="padding: 3px 8px; font-size: 0.6875rem; border: 1px solid #0d8a4e; color: #0d8a4e; background: transparent; border-radius: 4px; cursor: pointer; font-weight: 500;" type="button">Reactivate</button>`
            : `<button class="btn-user-status-action" data-user-id="${escapeHtml(u.id)}" data-action="suspended" style="padding: 3px 8px; font-size: 0.6875rem; border: 1px solid #ba1a1a; color: #ba1a1a; background: transparent; border-radius: 4px; cursor: pointer; font-weight: 500;" type="button">Suspend</button>`;

          tr.innerHTML = `
            <td>
              <div style="font-weight: 600; color: var(--on-surface);">${escapeHtml(u.name || "User")}</div>
              <div style="font-size: 0.6875rem; color: var(--on-surface-variant); font-family: var(--font-mono);">${escapeHtml(u.email || "—")}</div>
            </td>
            <td>
              <span class="admin-nav-chip" style="font-size: 0.6875rem;">
                <span class="material-symbols-outlined text-[12px]">${isGoogle ? "passkey" : "mail"}</span>
                ${escapeHtml(u.auth_provider || "email")}
              </span>
            </td>
            <td>${verifiedBadge}</td>
            <td>${statusBadge}</td>
            <td style="font-family: var(--font-mono); font-size: 0.6875rem;">${formatIST(u.created_at)}</td>
            <td style="font-family: var(--font-mono); font-size: 0.6875rem;">${formatIST(u.last_login_at)}</td>
            <td style="text-align: center; font-weight: 600;">${u.total_conversations || 0}</td>
            <td style="text-align: center; font-weight: 600;">${u.total_messages || 0}</td>
            <td style="text-align: right; white-space: nowrap;">
              <button class="btn-user-inspect" data-user-id="${escapeHtml(u.id)}" style="padding: 3px 8px; font-size: 0.6875rem; border: 1px solid var(--border-color); background: var(--surface-container-low); border-radius: 4px; cursor: pointer; margin-right: 4px;" type="button">View Dossiers</button>
              ${toggleStatusBtn}
            </td>
          `;
          tbody.appendChild(tr);
        });

        // Attach event listeners to buttons
        tbody.querySelectorAll(".btn-user-inspect").forEach((btn) => {
          btn.addEventListener("click", () => {
            const uid = btn.getAttribute("data-user-id");
            openUserDetailModal(uid);
          });
        });

        tbody.querySelectorAll(".btn-user-status-action").forEach((btn) => {
          btn.addEventListener("click", () => {
            const uid = btn.getAttribute("data-user-id");
            const newStatus = btn.getAttribute("data-action");
            changeUserStatus(uid, newStatus);
          });
        });
      }
    }

    // Pagination info
    const paginationEl = document.getElementById("userPaginationInfo");
    const prevBtn = document.getElementById("btnUserPrevPage");
    const nextBtn = document.getElementById("btnUserNextPage");
    const page = state.userTracking.page || 0;
    const limit = state.userTracking.limit || 20;
    const total = state.userTracking.total_users_count || 0;
    const from = total === 0 ? 0 : page * limit + 1;
    const to = Math.min((page + 1) * limit, total);

    if (paginationEl) paginationEl.textContent = `Showing ${from} - ${to} of ${total} users`;
    if (prevBtn) prevBtn.disabled = page <= 0;
    if (nextBtn) nextBtn.disabled = to >= total;

    // Render Global Activity Table
    const actBody = document.getElementById("activityTableBody");
    if (actBody) {
      actBody.innerHTML = "";
      const acts = state.userTracking.activities || [];
      if (acts.length === 0) {
        actBody.innerHTML = `
          <tr>
            <td colspan="5" style="text-align: center; padding: 2rem; color: var(--on-surface-variant);">
              No activity log entries found.
            </td>
          </tr>
        `;
      } else {
        acts.forEach((a) => {
          const tr = document.createElement("tr");
          let metaStr = "—";
          if (a.metadata && Object.keys(a.metadata).length > 0) {
            metaStr = escapeHtml(JSON.stringify(a.metadata));
          }
          tr.innerHTML = `
            <td style="font-family: var(--font-mono); font-size: 0.6875rem; white-space: nowrap;">${formatIST(a.created_at)}</td>
            <td>
              <span class="admin-nav-chip" style="font-size: 0.6875rem;">${escapeHtml(a.event_type)}</span>
            </td>
            <td style="font-family: var(--font-mono); font-size: 0.6875rem;">${escapeHtml(a.user_id ? String(a.user_id).slice(0, 12) + "..." : "system")}</td>
            <td style="font-family: var(--font-mono); font-size: 0.6875rem;">${escapeHtml(a.ip_address || "—")}</td>
            <td style="font-family: var(--font-mono); font-size: 0.6875rem; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${metaStr}">${metaStr}</td>
          `;
          actBody.appendChild(tr);
        });
      }
    }
  }

  async function openUserDetailModal(userId) {
    const modal = document.getElementById("userDetailModalBackdrop");
    if (!modal) return;

    try {
      const res = await apiRequest(`/tracking/users/${encodeURIComponent(userId)}`);
      if (!res.ok) {
        showToast("Failed to load user details", "error");
        return;
      }
      const data = await res.json();
      const p = data.profile || {};
      const convs = data.conversations || [];
      const timeline = data.activity_timeline || [];

      const initialEl = document.getElementById("modalUserInitial");
      const nameEl = document.getElementById("modalUserName");
      const emailEl = document.getElementById("modalUserEmail");
      const idEl = document.getElementById("modalUserId");
      const providerEl = document.getElementById("modalUserProviderBadge");
      const statusEl = document.getElementById("modalUserStatusBadge");
      const createdEl = document.getElementById("modalUserCreated");
      const convCountEl = document.getElementById("modalUserConvCount");
      const convsContainer = document.getElementById("modalUserConversationsContainer");
      const timelineContainer = document.getElementById("modalUserTimelineContainer");

      const displayName = p.name || p.email || "User";
      if (initialEl) initialEl.textContent = (displayName[0] || "U").toUpperCase();
      if (nameEl) nameEl.textContent = displayName;
      if (emailEl) emailEl.textContent = p.email || "No email";
      if (idEl) idEl.textContent = p.id;
      if (providerEl) {
        providerEl.innerHTML = `<span class="admin-nav-chip" style="font-size: 0.6875rem;">${escapeHtml(p.auth_provider || "email")}</span> ${p.email_verified ? '<span style="color: #0d8a4e; font-size: 0.6875rem;">Verified</span>' : '<span style="color: #b26b00; font-size: 0.6875rem;">Unverified</span>'}`;
      }
      if (statusEl) {
        const isSusp = p.status === "suspended";
        statusEl.innerHTML = isSusp
          ? `<span style="color: #ba1a1a; font-weight: 600;">Suspended</span>`
          : `<span style="color: #0d8a4e; font-weight: 600;">Active</span>`;
      }
      if (createdEl) createdEl.textContent = formatIST(p.created_at);
      if (convCountEl) convCountEl.textContent = convs.length;

      // Render conversations (read-only)
      if (convsContainer) {
        convsContainer.innerHTML = "";
        if (convs.length === 0) {
          convsContainer.innerHTML = `<div style="font-size: 0.75rem; color: var(--on-surface-variant); text-align: center; padding: 12px;">No conversations recorded for this user.</div>`;
        } else {
          convs.forEach((c, idx) => {
            const card = document.createElement("div");
            card.style.cssText = "background: var(--surface-container-low); border: 1px solid var(--border-color); border-radius: var(--radius-sm); padding: 10px; margin-bottom: 6px;";
            const msgs = c.messages || [];
            let msgsHtml = "";
            msgs.forEach((m) => {
              const isUser = m.role === "user";
              msgsHtml += `
                <div style="margin-top: 6px; padding: 6px 8px; border-radius: 4px; background: ${isUser ? 'rgba(0, 102, 136, 0.08)' : 'var(--surface-container-lowest, #fff)'}; font-size: 0.75rem;">
                  <div style="font-weight: 600; font-size: 0.6875rem; color: ${isUser ? 'var(--primary)' : 'var(--on-surface)'}; margin-bottom: 2px;">
                    ${isUser ? 'User Inquiry' : 'Assistant Synthesis'} (${formatIST(m.created_at, false)})
                  </div>
                  <div style="white-space: pre-wrap; word-break: break-word; color: var(--on-surface); max-height: 120px; overflow-y: auto;">${escapeHtml(m.content || '')}</div>
                </div>
              `;
            });

            card.innerHTML = `
              <div style="display: flex; justify-content: space-between; align-items: center;">
                <div style="font-weight: 600; font-size: 0.8125rem; color: var(--on-surface);">${escapeHtml(c.title || 'Untitled Dossier')}</div>
                <div style="font-size: 0.6875rem; color: var(--on-surface-variant); font-family: var(--font-mono);">${msgs.length} messages &bull; ${formatIST(c.updated_at || c.created_at, false)}</div>
              </div>
              <div style="margin-top: 6px; border-top: 1px solid var(--border-color); padding-top: 4px;">
                ${msgsHtml || '<span style="font-size: 0.6875rem; color: var(--on-surface-variant);">No messages</span>'}
              </div>
            `;
            convsContainer.appendChild(card);
          });
        }
      }

      // Render timeline
      if (timelineContainer) {
        timelineContainer.innerHTML = "";
        if (timeline.length === 0) {
          timelineContainer.innerHTML = `<div style="font-size: 0.75rem; color: var(--on-surface-variant); text-align: center; padding: 8px;">No activity logs recorded.</div>`;
        } else {
          timeline.forEach((t) => {
            const item = document.createElement("div");
            item.style.cssText = "display: flex; align-items: center; justify-content: space-between; padding: 4px 6px; border-bottom: 1px dashed var(--border-color);";
            let meta = "";
            if (t.metadata && Object.keys(t.metadata).length > 0) {
              meta = ` &bull; ${escapeHtml(JSON.stringify(t.metadata))}`;
            }
            item.innerHTML = `
              <div>
                <span style="font-weight: 600; color: var(--primary);">${escapeHtml(t.event_type)}</span>
                <span style="color: var(--on-surface-variant);">${meta}</span>
              </div>
              <div style="color: var(--outline); font-size: 0.6875rem; white-space: nowrap; margin-left: 12px;">${formatIST(t.created_at)}</div>
            `;
            timelineContainer.appendChild(item);
          });
        }
      }

      modal.style.display = "flex";
      modal.classList.add("active");
    } catch (e) {
      console.warn("Could not open user detail modal:", e);
      showToast("Error loading user profile", "error");
    }
  }

  function closeUserDetailModal() {
    const modal = document.getElementById("userDetailModalBackdrop");
    if (modal) {
      modal.style.display = "none";
      modal.classList.remove("active");
    }
  }

  async function changeUserStatus(userId, newStatus) {
    try {
      const res = await apiRequest(`/tracking/users/${encodeURIComponent(userId)}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus })
      });
      if (res.ok) {
        showToast(`User status updated to ${newStatus}`, "success");
        await fetchUserTrackingData();
      } else {
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || "Failed to update user status", "error");
      }
    } catch (e) {
      showToast("Network error updating user status", "error");
    }
  }

  // ---------- DESTRUCTIVE ACTION SAFEGUARD ENGINE ----------
  function requestDestructiveConfirmation(type, targetId, title) {
    pendingDestructiveAction = { type, targetId, title };

    const modal = document.getElementById("destructiveConfirmModal");
    const descEl = document.getElementById("destructiveTargetDescription");
    const inputEl = document.getElementById("destructiveConfirmInput");
    const execBtn = document.getElementById("destructiveExecuteBtn");

    if (descEl) {
      descEl.textContent = `Action will permanently purge: "${title}" (ID: ${targetId}). This action is strictly irreversible and recorded in the immutable audit trail.`;
    }
    if (inputEl) {
      inputEl.value = "";
    }
    if (execBtn) {
      execBtn.disabled = true;
      execBtn.classList.add("opacity-50", "cursor-not-allowed");
    }

    closeAllModals();
    if (modal) modal.classList.add("active");
  }

  async function executePendingDestructiveAction() {
    if (!pendingDestructiveAction) return;

    const { type, targetId, title } = pendingDestructiveAction;

    try {
      if (isBackendConnected) {
        if (type === "cache_clear") {
          const res = await apiRequest("/memory/cache/clear?confirm=true", {
            method: "POST",
            headers: { "X-Confirm-Destructive": "true" }
          });
          if (res.ok) {
            const result = await res.json();
            showToast(result.message || "Semantic cache completely flushed.", "success");
            await fetchMemory();
            await fetchAudit();
          } else {
            throw new Error("Backend rejected cache clear");
          }
        } else if (type === "cache_entry") {
          const res = await apiRequest(`/memory/cache/${encodeURIComponent(targetId)}?confirm=true`, {
            method: "DELETE",
            headers: { "X-Confirm-Destructive": "true" }
          });
          if (res.ok) {
            const result = await res.json();
            showToast(result.message || `Cache entry ${targetId} invalidated.`, "success");
            await fetchMemory();
            await fetchAudit();
          } else {
            throw new Error("Backend rejected cache entry invalidation");
          }
        } else if (type === "ltm_report") {
          const res = await apiRequest(`/memory/reports/${encodeURIComponent(targetId)}?confirm=true`, {
            method: "DELETE",
            headers: { "X-Confirm-Destructive": "true" }
          });
          if (res.ok) {
            const result = await res.json();
            showToast(result.message || `LTM Report ${targetId} purged from pgvector.`, "success");
            await fetchMemory();
            await fetchAudit();
          } else {
            throw new Error("Backend rejected report deletion");
          }
        }
      } else {
        throw new Error("Offline mode");
      }
    } catch (e) {
      // Local fallback execution
      if (type === "cache_clear") {
        state.memory.cache_entries = [];
        appendAuditLog({
          action: "cache.clear",
          resource_type: "cache",
          resource_id: "all_keys",
          status: "success",
          details: { confirmed: true, flushed_all: true }
        });
        showToast("Semantic cache completely flushed.", "success");
      } else if (type === "cache_entry") {
        state.memory.cache_entries = state.memory.cache_entries.filter((c) => c.entry_id !== targetId);
        appendAuditLog({
          action: "cache.invalidate",
          resource_type: "cache_entry",
          resource_id: targetId,
          status: "success",
          details: { confirmed: true, topic: title }
        });
        showToast(`Cache entry ${targetId} invalidated.`, "success");
      } else if (type === "ltm_report") {
        state.memory.ltm_reports = state.memory.ltm_reports.filter((r) => r.id !== targetId);
        appendAuditLog({
          action: "ltm.report_delete",
          resource_type: "ltm_report",
          resource_id: targetId,
          status: "success",
          details: { confirmed: true, topic: title }
        });
        showToast(`LTM Report ${targetId} purged from pgvector.`, "success");
      }
      renderMemoryView();
    }

    closeAllModals();
    pendingDestructiveAction = null;
  }

  // ---------- USER MODE SWITCHING & ADMIN AUTHENTICATION ----------
  function openSwitchUserModal() {
    closeAllModals();
    const modal = document.getElementById("switch-user-modal");
    if (modal) {
      modal.classList.add("active");
      const tabUser = document.getElementById("switch-tab-user");
      const tabAdmin = document.getElementById("switch-tab-admin");
      const googleSection = document.getElementById("googleAdminAuthSection");
      const modalTitle = document.getElementById("switch-user-modal-title");
      const modalSubtitle = document.getElementById("switch-user-modal-subtitle");
      const btnSubmitText = document.getElementById("btn-switch-user-text");
      const emailInput = document.getElementById("switchUserEmailInput");
      const passInput = document.getElementById("switchUserPasswordInput");
      const errBanner = document.getElementById("switch-user-error-banner");

      tabUser?.classList.add("active");
      tabAdmin?.classList.remove("active");
      if (googleSection) googleSection.style.display = "none";
      const switchForm = document.getElementById("switchUserForm");
      if (switchForm) switchForm.style.display = "flex";
      if (modalTitle) modalTitle.textContent = "Sign In as User";
      if (modalSubtitle) modalSubtitle.textContent = "Enter user credentials to switch to User Mode";
      if (btnSubmitText) btnSubmitText.textContent = "Sign In as User";
      if (emailInput) emailInput.value = "";
      if (passInput) {
        passInput.value = "";
        setTimeout(() => passInput.focus(), 150);
      }
      if (errBanner) errBanner.style.display = "none";
    }
  }

  function openAdminLoginModal(msg = null) {
    closeAllModals();
    const modal = document.getElementById("switch-user-modal");
    if (modal) {
      modal.classList.add("active");
      const tabAdmin = document.getElementById("switch-tab-admin");
      const tabUser = document.getElementById("switch-tab-user");
      const googleSection = document.getElementById("googleAdminAuthSection");
      const switchForm = document.getElementById("switchUserForm");
      const modalTitle = document.getElementById("switch-user-modal-title");
      const modalSubtitle = document.getElementById("switch-user-modal-subtitle");
      const btnSubmitText = document.getElementById("btn-switch-user-text");
      const emailInput = document.getElementById("switchUserEmailInput");
      const passInput = document.getElementById("switchUserPasswordInput");
      const errBanner = document.getElementById("switch-user-error-banner");
      const errText = document.getElementById("switch-user-error-text");

      tabAdmin?.classList.add("active");
      tabUser?.classList.remove("active");
      if (googleSection) googleSection.style.display = "flex";
      if (switchForm) switchForm.style.display = "none";
      if (modalTitle) modalTitle.textContent = "Admin Portal Sign In";
      if (modalSubtitle) modalSubtitle.textContent = msg || "Sign in with your authorized Google Admin account";
      if (btnSubmitText) btnSubmitText.textContent = "Sign In as Admin";
      if (emailInput) emailInput.value = "";
      if (passInput) passInput.value = "";

      if (msg && errBanner && errText) {
        errText.textContent = msg;
        errBanner.style.display = "flex";
      } else if (errBanner) {
        errBanner.style.display = "none";
      }

      initGoogleAdminButton();
    }
  }

  async function initGoogleAdminButton() {
    try {
      const res = await fetch(`${API_ROOT}/auth/config`, { headers: { "Accept": "application/json" } });
      if (!res.ok) return;
      const cfg = await res.json();
      const cid = cfg.google_client_id;
      if (!cid) {
        console.warn("No GOOGLE_CLIENT_ID returned from /auth/config");
        return;
      }

      function renderGSI() {
        if (window.google && window.google.accounts && window.google.accounts.id) {
          google.accounts.id.initialize({
            client_id: cid,
            callback: handleGoogleAdminCredentialResponse,
            auto_select: false,
          });
          const gateBtn = document.getElementById("googleAdminSignInBtnGate");
          if (gateBtn) {
            gateBtn.innerHTML = "";
            google.accounts.id.renderButton(gateBtn, {
              theme: "outline",
              size: "large",
              type: "standard",
              shape: "rectangular",
              text: "signin_with",
              logo_alignment: "left",
              width: 320,
            });
          }
          const btnContainer = document.getElementById("googleAdminSignInBtn");
          if (btnContainer && btnContainer !== gateBtn) {
            btnContainer.innerHTML = "";
            google.accounts.id.renderButton(btnContainer, {
              theme: "outline",
              size: "large",
              type: "standard",
              shape: "rectangular",
              text: "signin_with",
              logo_alignment: "left",
              width: 280,
            });
          }
          googleAdminAuthInitialized = true;
        } else {
          setTimeout(renderGSI, 200);
        }
      }
      renderGSI();
    } catch (e) {
      console.warn("Failed to initialize Google Admin Auth:", e);
    }
  }

  // Username + password sign-in on the admin gate (POST /auth/login), alongside Google sign-in
  function initAdminPasswordLogin() {
    const form = document.getElementById("adminPasswordLoginForm");
    if (!form) return;
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      await handleAdminPasswordLogin();
    });
  }

  function showAdminGateError(message) {
    const gateBanner = document.getElementById("admin-gate-error-banner");
    const gateText = document.getElementById("admin-gate-error-text");
    if (gateBanner && gateText) {
      gateText.textContent = message;
      gateBanner.style.display = "flex";
    }
  }

  async function handleAdminPasswordLogin() {
    const usernameInput = document.getElementById("adminPasswordLoginUsername");
    const passwordInput = document.getElementById("adminPasswordLoginPassword");
    const button = document.getElementById("adminPasswordLoginButton");
    const gateBanner = document.getElementById("admin-gate-error-banner");
    if (gateBanner) gateBanner.style.display = "none";

    let username = "";
    if (usernameInput) username = usernameInput.value.trim();
    let password = "";
    if (passwordInput) password = passwordInput.value;
    if (!username || !password) {
      showAdminGateError("Enter your admin username and password.");
      return;
    }

    if (button) button.disabled = true;
    try {
      const res = await fetch(`${API_ROOT}/auth/login`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        let detail = "Incorrect username or password";
        if (typeof data.detail === "string") detail = data.detail;
        showAdminGateError(detail);
        showToast(detail, "error");
        return;
      }
      if (data.role !== "admin") {
        showAdminGateError("Not authorised. This account is not an administrator.");
        showToast("Not an administrator account", "error");
        return;
      }

      authToken = data.access_token;
      sessionStorage.setItem("admin_access_token", authToken);
      if (passwordInput) passwordInput.value = "";

      const gate = document.getElementById("admin-auth-gate");
      if (gate) gate.style.display = "none";
      const root = document.getElementById("app-root");
      if (root) root.style.display = "";

      updateAdminProfileDisplay({ username: data.username, name: data.username, role: data.role });
      closeAllModals();
      showToast(`Welcome, ${data.username}!`, "success");
      isBackendConnected = true;
      updateBackendStatusBadge(true);

      initRouting();
      initGlobalControls();
      renderAllViews();
      handleKeyboardShortcuts();
      await fetchAllLiveTelemetry();
      initPollingTimer();
    } catch (e) {
      showAdminGateError("Connection failed while signing in.");
      showToast("Sign-in failed: network error", "error");
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function handleGoogleAdminCredentialResponse(response) {
    const errBanner = document.getElementById("switch-user-error-banner");
    const errText = document.getElementById("switch-user-error-text");
    const gateBanner = document.getElementById("admin-gate-error-banner");
    const gateText = document.getElementById("admin-gate-error-text");
    if (errBanner) errBanner.style.display = "none";
    if (gateBanner) gateBanner.style.display = "none";

    try {
      const res = await fetch(`${API_ROOT}/auth/google`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify({ credential: response.credential }),
      });

      if (res.ok) {
        const data = await res.json();
        authToken = data.access_token;
        sessionStorage.setItem("admin_access_token", authToken);

        const gate = document.getElementById("admin-auth-gate");
        if (gate) gate.style.display = "none";
        const root = document.getElementById("app-root");
        if (root) root.style.display = "";

        updateAdminProfileDisplay(data.user);
        closeAllModals();
        showToast(`Welcome, ${data.user.name || data.user.email}!`, "success");
        isBackendConnected = true;
        updateBackendStatusBadge(true);

        initRouting();
        initGlobalControls();
        renderAllViews();
        handleKeyboardShortcuts();
        await fetchAllLiveTelemetry();
        initPollingTimer();
      } else {
        const err = await res.json().catch(() => ({}));
        const detail = err.detail || "Not authorised. Only registered administrators may access Admin Mode.";
        if (gateBanner && gateText) {
          gateText.textContent = detail;
          gateBanner.style.display = "flex";
        }
        if (errBanner && errText) {
          errText.textContent = detail;
          errBanner.style.display = "flex";
        }
        showToast(detail, "error");
      }
    } catch (e) {
      const msg = "Connection failed while authenticating with Google.";
      if (gateBanner && gateText) {
        gateText.textContent = msg;
        gateBanner.style.display = "flex";
      }
      if (errBanner && errText) {
        errText.textContent = msg;
        errBanner.style.display = "flex";
      }
      showToast("Authentication failed: network error", "error");
    }
  }

  async function verifyAndSwitchToUser() {
    const tabAdmin = document.getElementById("switch-tab-admin");
    const isAdminTab = tabAdmin && tabAdmin.classList.contains("active");

    const emailInput = document.getElementById("switchUserEmailInput");
    const passInput = document.getElementById("switchUserPasswordInput");
    const errBanner = document.getElementById("switch-user-error-banner");
    const errText = document.getElementById("switch-user-error-text");

    const email = (emailInput?.value || "").trim().toLowerCase();
    const password = (passInput?.value || "").trim();

    if (!email || !password) {
      if (errBanner && errText) {
        errText.textContent = "Please enter both credentials.";
        errBanner.style.display = "flex";
      }
      return false;
    }

    // If on the Admin Tab: Admin password login is decommissioned
    if (isAdminTab) {
      if (errBanner && errText) {
        errText.textContent = "Admin password login has been decommissioned. Please sign in with your authorized Google Admin account.";
        errBanner.style.display = "flex";
      }
      showToast("Password login decommissioned. Sign in with Google.", "error");
      return false;
    }

    // On User Tab: Switch to User Mode
    let loginSucceeded = false;
    let authErrorDetail = null;

    try {
      const resp = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-Requested-With": "XMLHttpRequest"
        },
        body: JSON.stringify({ email: email, password: password }),
      });
      if (resp.ok) {
        loginSucceeded = true;
      } else {
        const errData = await resp.json().catch(() => ({}));
        authErrorDetail = errData.detail || "Incorrect user password.";
      }
    } catch (e) {
      authErrorDetail = "Unable to reach user authentication service.";
    }

    if (loginSucceeded) {
      authToken = null;
      sessionStorage.removeItem("admin_access_token");
      localStorage.removeItem("admin_access_token");

      // Invalidate admin session so switching always requires fresh login
      await fetch(`${API_ROOT}/auth/logout`, {
        method: "POST",
        credentials: "include",
        headers: { "X-Requested-With": "XMLHttpRequest" }
      }).catch(() => {});

      closeAllModals();
      showToast("User credentials verified! Switching to User Mode...", "success");
      setTimeout(() => {
        window.location.href = "../user/index.html";
      }, 350);
      return true;
    } else {
      const msg = authErrorDetail || "Verification failed: Invalid user password. Access denied.";
      if (errBanner && errText) {
        errText.textContent = msg;
        errBanner.style.display = "flex";
      }
      passInput?.classList.add("input-error");
      setTimeout(() => passInput?.classList.remove("input-error"), 600);
      showToast(msg, "error");
      return false;
    }
  }

  async function lockAdminSession() {
    try {
      await fetch(`${API_ROOT}/auth/logout`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Accept": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          ...(authToken ? { "Authorization": `Bearer ${authToken}` } : {}),
        },
      });
    } catch (e) {
      console.warn("Logout error:", e);
    }
    authToken = null;
    sessionStorage.removeItem("admin_access_token");
    localStorage.removeItem("admin_access_token");
    if (pollIntervalTimer) {
      clearInterval(pollIntervalTimer);
      pollIntervalTimer = null;
    }
    const root = document.getElementById("app-root");
    if (root) root.style.display = "none";
    const gate = document.getElementById("admin-auth-gate");
    if (gate) gate.style.display = "flex";

    updateAdminProfileDisplay(null);
    showToast("Admin session locked. Please sign in to continue.", "info");
    initGoogleAdminButton();
  }

  function closeAllModals() {
    document.querySelectorAll(".modal-backdrop").forEach((m) => {
      m.classList.remove("active");
    });
    pendingDestructiveAction = null;
    const errBanner = document.getElementById("switch-user-error-banner");
    if (errBanner) errBanner.style.display = "none";
  }

  // ---------- DATA EXPORT ENGINE ----------
  async function exportScoresData(format) {
    try {
      if (isBackendConnected) {
        const res = await apiRequest(`/export/scores/${format}`);
        if (res.ok) {
          const blob = await res.blob();
          const fileName = `scores_registry.${format}`;
          downloadBlob(blob, fileName);
          showToast(`Scores exported as ${format.toUpperCase()} from database`, "success");
          fetchAudit();
          return;
        }
      }
    } catch (e) {
      // Offline generation fallback
    }

    if (format === "csv") {
      let csv = "id,timestamp,topic,overall,relevance,accuracy,clarity,comment\n";
      (state.quality.scores || []).forEach((s) => {
        csv += `"${s.id}","${s.timestamp}","${(s.topic || "").replace(/"/g, '""')}",${s.overall ?? ""},${s.relevance ?? ""},${s.accuracy ?? ""},${s.clarity ?? ""},"${(s.comment || "").replace(/"/g, '""')}"\n`;
      });
      downloadFile(csv, "scores_registry.csv", "text/csv");
      showToast("Scores exported as CSV", "success");
    } else {
      const jsonStr = JSON.stringify(state.quality.scores, null, 2);
      downloadFile(jsonStr, "scores_telemetry.json", "application/json");
      showToast("Scores exported as JSON", "success");
    }

    appendAuditLog({
      action: "export.data",
      resource_type: "scores",
      resource_id: `scores.${format}`,
      status: "success",
      details: { format, count: (state.quality.scores || []).length }
    });
  }

  function downloadBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 100);
  }

  function downloadFile(content, fileName, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    downloadBlob(blob, fileName);
  }

  // ---------- SEARCH & SHORTCUTS ----------
  function handleGlobalSearch(query) {
    const q = query.trim().toLowerCase();
    if (!q) {
      document.querySelectorAll("#tracesTableBody tr, #qualityScoresTableBody tr, #ltmReportsTableBody tr, #semanticCacheTableBody tr, #auditLogsTableBody tr").forEach((r) => {
        r.style.display = "";
      });
      return;
    }

    if (currentTab === "agent-traces") {
      const rows = document.querySelectorAll("#tracesTableBody tr");
      rows.forEach((row) => {
        const text = row.innerText.toLowerCase();
        row.style.display = text.includes(q) ? "" : "none";
      });
    } else if (currentTab === "quality-judge") {
      const rows = document.querySelectorAll("#qualityScoresTableBody tr");
      rows.forEach((row) => {
        const text = row.innerText.toLowerCase();
        row.style.display = text.includes(q) ? "" : "none";
      });
    } else if (currentTab === "memory-cache") {
      const rows = document.querySelectorAll("#ltmReportsTableBody tr, #semanticCacheTableBody tr");
      rows.forEach((row) => {
        const text = row.innerText.toLowerCase();
        row.style.display = text.includes(q) ? "" : "none";
      });
    } else if (currentTab === "audit-logs-config") {
      const rows = document.querySelectorAll("#auditLogsTableBody tr");
      rows.forEach((row) => {
        const text = row.innerText.toLowerCase();
        row.style.display = text.includes(q) ? "" : "none";
      });
    }
  }

  function handleKeyboardShortcuts() {
    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        const searchInput = document.getElementById("headerGlobalSearch");
        if (searchInput) searchInput.focus();
      }

      if (e.key === "Escape") {
        closeAllModals();
        document.getElementById("profile-dropdown")?.classList.remove("show");
        document.getElementById("btn-profile-trigger")?.classList.remove("active");
        document.getElementById("exportDropdownMenu")?.classList.remove("show");
      }
    });
  }

  // ---------- TOAST NOTIFICATIONS (Academic Editorial Intelligence) ----------
  function showToast(message, type = "info") {
    let container = document.getElementById("adminToastContainer");
    if (!container) {
      container = document.createElement("div");
      container.id = "adminToastContainer";
      container.className = "admin-toast-container";
      document.body.appendChild(container);
    }

    const toast = document.createElement("div");
    let icon = "info";
    if (type === "success") {
      icon = "check_circle";
    } else if (type === "warning") {
      icon = "warning";
    } else if (type === "error") {
      icon = "error";
    }

    toast.className = `admin-toast ${type}`;
    toast.innerHTML = `
      <span class="material-symbols-outlined text-[18px]" style="color: var(--primary);">${icon}</span>
      <span>${message}</span>
    `;

    container.appendChild(toast);

    requestAnimationFrame(() => {
      toast.classList.add("show");
    });

    setTimeout(() => {
      toast.classList.remove("show");
      setTimeout(() => {
        if (toast.parentElement) toast.parentElement.removeChild(toast);
      }, 250);
    }, 3200);
  }

  // Expose API controller for browser console or testing
  window.AdminController = {
    state,
    switchTab,
    exportScoresData,
    openHumanReviewModal,
    requestDestructiveConfirmation,
    openSwitchUserModal,
    verifyAndSwitchToUser,
    fetchAllLiveTelemetry,
    fetchUserTrackingData,
    openUserDetailModal,
    changeUserStatus,
    lockAdminSession
  };
})();
