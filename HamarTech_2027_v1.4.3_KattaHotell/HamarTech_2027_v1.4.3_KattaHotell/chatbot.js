(() => {
  "use strict";

  const root = document.getElementById("event-chatbot");
  if (!root) return;

  const launcher = document.getElementById("chatbot-launcher");
  const panel = document.getElementById("chatbot-panel");
  const closeButton = document.getElementById("chatbot-close");
  const form = document.getElementById("chatbot-form");
  const input = document.getElementById("chatbot-input");
  const sendButton = document.getElementById("chatbot-send");
  const messagesEl = document.getElementById("chatbot-messages");
  const typing = document.getElementById("chatbot-typing");
  const greeting = document.getElementById("chatbot-greeting");

  const copy = {
    no: {
      launcher: "Spør HT-boten", title: "Spør HamarTech", close: "Lukk chat",
      intro: "Jeg kan hjelpe deg med programmet, aktivitetene, stedet og samarbeidspartnerne.",
      greeting: "Hei! Hva lurer du på om HamarTech 2027?", placeholder: "Skriv en melding ...",
      send: "Send melding", typing: "Skriver ...",
      footnote: "KI-genererte svar kan være unøyaktige. Ikke skriv personlige eller sensitive opplysninger.",
      empty: "Skriv et spørsmål først.",
      offline: "Jeg fikk ikke kontakt med HamarTech-serveren. Prøv igjen senere, eller kontakt den som drifter nettsiden.",
      missingKey: "Chatbotten er ikke satt opp ennå. Serveren mangler en API-nøkkel.",
      disabled: "KI-chatbotten er midlertidig deaktivert av administratoren. Prøv igjen senere.",
      invalidKey: "KI-tjenesten avviste API-nøkkelen. Den som drifter nettsiden må kontrollere at nøkkelen er riktig og aktiv.",
      noCredits: "Chatbotten har ikke mer tilgjengelig API-kvote. Den som drifter tjenesten må kontrollere API-bruk, betalingsoppsett og forbruksgrenser.",
      rateLimit: "KI-tjenesten har for mange forespørsler akkurat nå. Vent litt og prøv igjen.",
      aiConnection: "HamarTech-serveren klarte ikke å koble til KI-tjenesten. Dette er en tilkoblingsfeil, ikke en melding om tom API-kvote.",
      aiUnavailable: "KI-tjenesten er midlertidig utilgjengelig. Prøv igjen senere.",
      aiConfig: "KI-tjenesten godtok ikke forespørselen. Serverens modell- eller chatbot-innstillinger må kontrolleres.",
      generic: "Beklager, det oppstod en feil. Prøv igjen om litt."
    },
    en: {
      launcher: "Ask HT bot", title: "Ask HamarTech", close: "Close chat",
      intro: "I can help with the programme, activities, location and partners.",
      greeting: "Hi! What would you like to know about HamarTech 2027?", placeholder: "Write a message ...",
      send: "Send message", typing: "Typing ...",
      footnote: "AI-generated answers may be inaccurate. Do not enter personal or sensitive information.",
      empty: "Please write a question first.",
      offline: "I could not reach the HamarTech server. Please try again later or contact the website administrator.",
      missingKey: "The chatbot has not been configured yet. The server is missing an API key.",
      disabled: "The AI chatbot has been temporarily disabled by the administrator. Please try again later.",
      invalidKey: "The AI service rejected the API key. The website administrator must check that the key is correct and active.",
      noCredits: "The chatbot has no remaining API quota. The service administrator must check API usage, billing and usage limits.",
      rateLimit: "The AI service is receiving too many requests. Please wait and try again.",
      aiConnection: "The HamarTech server could not connect to the AI service. This is a connection error, not an empty API quota.",
      aiUnavailable: "The AI service is temporarily unavailable. Please try again later.",
      aiConfig: "The AI service rejected the request. The server's model or chatbot settings need to be checked.",
      generic: "Sorry, something went wrong. Please try again shortly."
    }
  };

  const history = [];
  let busy = false;
  let greetingChanged = false;

  function language() {
    return document.documentElement.lang.toLowerCase().startsWith("en") ? "en" : "no";
  }

  function updateLanguage() {
    const t = copy[language()];
    launcher.querySelector(".chatbot-launcher-text").textContent = t.launcher;
    document.getElementById("chatbot-title").textContent = t.title;
    closeButton.setAttribute("aria-label", t.close);
    document.getElementById("chatbot-intro").textContent = t.intro;
    input.placeholder = t.placeholder;
    sendButton.setAttribute("aria-label", t.send);
    document.getElementById("chatbot-footnote").textContent = t.footnote;
    typing.querySelector("em").textContent = t.typing;
    panel.setAttribute("aria-label", t.title);
    if (!greetingChanged || history.length === 0) greeting.textContent = t.greeting;
  }

  function setOpen(open) {
    panel.hidden = !open;
    launcher.setAttribute("aria-expanded", String(open));
    if (open) input.focus();
    else launcher.focus();
  }

  function appendMessage(text, role, isError = false) {
    if (greeting.parentNode) greeting.remove();
    greetingChanged = true;

    const item = document.createElement("div");
    item.className = `chatbot-message ${role === "user" ? "chatbot-message-user" : "chatbot-message-assistant"}`;
    if (isError) item.classList.add("chatbot-message-error");
    item.textContent = text;
    messagesEl.appendChild(item);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return item;
  }

  function getErrorMessage(code, fallback) {
    const t = copy[language()];
    const messages = {
      API_KEY_MISSING: t.missingKey,
      CHATBOT_DISABLED: t.disabled,
      API_KEY_REJECTED: t.invalidKey,
      NO_API_CREDITS: t.noCredits,
      AI_RATE_LIMIT: t.rateLimit,
      SITE_RATE_LIMIT: t.rateLimit,
      AI_CONNECTION_ERROR: t.aiConnection,
      AI_SERVICE_UNAVAILABLE: t.aiUnavailable,
      AI_CONFIGURATION_ERROR: t.aiConfig,
      EMPTY_AI_RESPONSE: t.generic,
      REQUEST_TOO_LARGE: t.generic,
      INVALID_REQUEST: t.generic,
      INVALID_MESSAGES: t.generic
    };
    return messages[code] || fallback || t.generic;
  }

  async function sendMessage(text) {
    if (busy) return;
    const clean = text.trim();
    if (!clean) return;

    appendMessage(clean, "user");
    history.push({ role: "user", content: clean });
    if (history.length > 12) history.splice(0, history.length - 12);

    busy = true;
    sendButton.disabled = true;
    input.disabled = true;
    typing.hidden = false;
    messagesEl.scrollTop = messagesEl.scrollHeight;

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: history })
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = getErrorMessage(data.code, data.error);
        throw new Error(message);
      }

      const answer = typeof data.reply === "string" && data.reply.trim()
        ? data.reply.trim()
        : copy[language()].generic;

      history.push({ role: "assistant", content: answer });
      if (history.length > 12) history.splice(0, history.length - 12);
      appendMessage(answer, "assistant");
    } catch (error) {
      const message = error instanceof TypeError
        ? copy[language()].offline
        : (error.message || copy[language()].generic);
      appendMessage(message, "assistant", true);
    } finally {
      busy = false;
      sendButton.disabled = false;
      input.disabled = false;
      typing.hidden = true;
      input.focus();
    }
  }

  launcher.addEventListener("click", () => setOpen(panel.hidden));
  closeButton.addEventListener("click", () => setOpen(false));

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = input.value;
    if (!value.trim()) {
      input.focus();
      return;
    }
    input.value = "";
    await sendMessage(value);
  });

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) setOpen(false);
  });

  async function syncLauncherAvailability() {
    try {
      const response = await fetch("/api/chat/status", { cache: "no-store" });
      if (!response.ok) return;
      const status = await response.json();
      const disabled = status.enabled === false;
      launcher.hidden = disabled;
      if (disabled) setOpen(false);
    } catch (_) {
      // Keep the regular launcher visible if the status endpoint is temporarily unavailable.
    }
  }

  updateLanguage();
  syncLauncherAvailability();
  window.addEventListener("focus", syncLauncherAvailability);
  const languageObserver = new MutationObserver(updateLanguage);
  languageObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["lang"]
  });
})();
