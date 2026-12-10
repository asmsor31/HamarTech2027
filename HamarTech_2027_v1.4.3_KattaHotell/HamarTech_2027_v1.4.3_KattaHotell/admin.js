(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const loginPanel = $("admin-login-panel");
  const dashboard = $("admin-dashboard");
  const loginForm = $("admin-login-form");
  const loginButton = $("admin-login-submit");
  const loginMessage = $("admin-login-message");
  const rows = $("admin-registration-rows");
  const searchInput = $("admin-search");
  let chatbotEnabled = true;
  let searchTimer = null;

  const dayLabels = {
    monday: "Mandag", tuesday: "Tirsdag", wednesday: "Onsdag",
    thursday: "Torsdag", friday: "Fredag"
  };

  async function api(url, options = {}) {
    const response = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
      headers: { ...(options.headers || {}) }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || "Forespørselen kunne ikke fullføres.");
      error.status = response.status;
      error.code = data.code;
      throw error;
    }
    return data;
  }

  function showMessage(element, message, kind = "error") {
    element.textContent = message;
    element.hidden = !message;
    element.classList.toggle("is-success", kind === "success");
    element.classList.toggle("is-error", kind === "error");
  }

  function showLogin(message = "") {
    dashboard.hidden = true;
    loginPanel.hidden = false;
    if (message) showMessage(loginMessage, message);
  }

  function showDashboard() {
    loginPanel.hidden = true;
    dashboard.hidden = false;
    showMessage(loginMessage, "");
  }

  function formatDate(value) {
    if (!value) return "–";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "–";
    return new Intl.DateTimeFormat("no-NO", { dateStyle: "medium", timeStyle: "short" }).format(date);
  }

  function addCell(row, text) {
    const cell = document.createElement("td");
    cell.textContent = text;
    row.appendChild(cell);
  }

  function renderRegistrations(data) {
    rows.replaceChildren();
    $("admin-total").textContent = String(data.total);
    $("admin-competition-total").textContent = String(data.competitionTotal ?? data.registrations.filter((item) => item.competition).length);
    const query = searchInput.value.trim();
    $("admin-results-label").textContent = `${data.total} treff${query ? ` for «${query}»` : " totalt"}${data.truncated ? " · viser de siste 250" : ""}`;

    if (!data.registrations.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 5;
      cell.className = "admin-empty";
      cell.textContent = query ? "Ingen påmeldinger passet med søket." : "Det er ingen påmeldinger i databasen ennå.";
      row.appendChild(cell);
      rows.appendChild(row);
      return;
    }

    for (const item of data.registrations) {
      const row = document.createElement("tr");
      addCell(row, item.name);
      addCell(row, item.email);
      addCell(row, Array.isArray(item.days) ? item.days.map((day) => dayLabels[day] || day).join(", ") : "–");
      const competitionCell = document.createElement("td");
      const competition = document.createElement("span");
      competition.className = item.competition ? "admin-tag admin-tag-yes" : "admin-tag";
      competition.textContent = item.competition ? "Ja" : "Nei";
      competitionCell.appendChild(competition);
      row.appendChild(competitionCell);
      addCell(row, formatDate(item.createdAt));
      rows.appendChild(row);
    }
  }

  async function loadRegistrations() {
    showMessage($("admin-list-message"), "");
    rows.innerHTML = '<tr><td colspan="5" class="admin-empty">Laster påmeldinger …</td></tr>';
    const query = searchInput.value.trim();
    try {
      const data = await api(`/api/admin/registrations${query ? `?q=${encodeURIComponent(query)}` : ""}`);
      renderRegistrations(data);
    } catch (error) {
      if (error.status === 401) return showLogin("Økten er utløpt. Logg inn på nytt.");
      rows.replaceChildren();
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 5;
      cell.className = "admin-empty";
      cell.textContent = error.message;
      row.appendChild(cell);
      rows.appendChild(row);
      showMessage($("admin-list-message"), error.message);
      $("admin-results-label").textContent = "Kunne ikke hente påmeldingene.";
      $("admin-total").textContent = "–";
      $("admin-competition-total").textContent = "–";
    }
  }

  function renderChatbotStatus(enabled) {
    chatbotEnabled = enabled;
    const state = $("admin-chatbot-state");
    state.textContent = enabled ? "Aktiv" : "Deaktivert";
    state.classList.toggle("is-off", !enabled);
    $("admin-chatbot-description").textContent = enabled
      ? "Chatbotten er tilgjengelig for besøkende."
      : "Chatbotten er midlertidig stengt for besøkende.";
    $("admin-chatbot-toggle").textContent = enabled ? "Deaktiver chatbot" : "Aktiver chatbot";
    $("admin-chatbot-toggle").disabled = false;
  }

  async function loadStatus() {
    try {
      const status = await api("/api/admin/chatbot");
      renderChatbotStatus(status.chatbotEnabled);
    } catch (error) {
      if (error.status === 401) return showLogin("Økten er utløpt. Logg inn på nytt.");
      $("admin-chatbot-state").textContent = "Ukjent";
      showMessage($("admin-chatbot-message"), error.message);
    }

    try {
      const health = await api("/api/health");
      const databaseState = health.registrationDatabase || "ukjent";
      $("admin-database-state").textContent = health.registrationEnabled ? "Tilkoblet" : "Ikke klar";
      $("admin-database-state").classList.toggle("admin-value-ok", Boolean(health.registrationEnabled));
      $("admin-database-detail").textContent = health.registrationEnabled ? "MariaDB er tilgjengelig" : `${databaseState} · ${health.registrationError || "kontroller oppsettet"}`;
    } catch (_) {
      $("admin-database-state").textContent = "Ukjent";
      $("admin-database-detail").textContent = "Kunne ikke kontrollere status";
    }
  }

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    showMessage(loginMessage, "");
    loginButton.disabled = true;
    const password = $("admin-password").value;
    try {
      await api("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password })
      });
      loginForm.reset();
      showDashboard();
      await Promise.all([loadStatus(), loadRegistrations()]);
    } catch (error) {
      showMessage(loginMessage, error.message);
    } finally {
      loginButton.disabled = false;
    }
  });

  $("admin-logout").addEventListener("click", async () => {
    try {
      await api("/api/admin/logout", { method: "POST" });
    } catch (_) { /* Always return the interface to the login screen. */ }
    showLogin("Du er logget ut.");
  });

  $("admin-chatbot-toggle").addEventListener("click", async () => {
    const button = $("admin-chatbot-toggle");
    button.disabled = true;
    showMessage($("admin-chatbot-message"), "");
    try {
      const result = await api("/api/admin/chatbot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !chatbotEnabled })
      });
      renderChatbotStatus(result.chatbotEnabled);
      showMessage($("admin-chatbot-message"), result.chatbotEnabled ? "Chatbotten er aktivert igjen." : "Chatbotten er nå midlertidig deaktivert.", "success");
    } catch (error) {
      if (error.status === 401) showLogin("Økten er utløpt. Logg inn på nytt.");
      else showMessage($("admin-chatbot-message"), error.message);
    } finally {
      button.disabled = false;
    }
  });

  $("admin-search-form").addEventListener("submit", (event) => {
    event.preventDefault();
    loadRegistrations();
  });
  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadRegistrations, 250);
  });
  $("admin-refresh").addEventListener("click", () => {
    loadStatus();
    loadRegistrations();
  });

  (async () => {
    try {
      const session = await api("/api/admin/session");
      if (session.authenticated) {
        showDashboard();
        await Promise.all([loadStatus(), loadRegistrations()]);
      } else {
        showLogin();
      }
    } catch (error) {
      showLogin(error.message);
    }
  })();
})();
