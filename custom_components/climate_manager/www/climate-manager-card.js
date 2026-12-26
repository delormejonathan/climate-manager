/**
 * climate-manager-card  v0.24.5
 *
 * Instrument-panel redesign. Can be used as an all-in-one card or as
 * five separate widgets for dashboards:
 *   - custom:climate-manager-status-card
 *   - custom:climate-manager-pilotage-card
 *   - custom:climate-manager-manual-card
 *   - custom:climate-manager-profiles-card
 *   - custom:climate-manager-sessions-card
 *
 * Usage:
 *   type: custom:climate-manager-card
 *   zone: rdc
 *   title: Salon (RDC)
 *   climate_entity: climate.salon
 */

// Each state has a tone class for the header tag (dot color + animation):
//   active = lime pulsing dot (cycle running)
//   warn   = amber (transient/transitional)
//   alert  = red (override / window open)
//   idle   = gray (no animation)
const STATE_META = {
  idle:        { label: "En veille",       color: "#8A92A0", icon: "mdi:power-sleep", tone: "idle" },
  running:     { label: "Actif",           color: "#D6FF00", icon: "mdi:fan", tone: "active" },
  manual_override_timed: { label: "Override", color: "#F26D5B", icon: "mdi:account-clock", tone: "alert" },
  manual_override_free:  { label: "Manuel",   color: "#F26D5B", icon: "mdi:account-edit", tone: "alert" },
  window_open: { label: "Fenêtre ouverte", color: "#F5A056", icon: "mdi:window-open", tone: "warn" },
};

const HVAC_ICONS = {
  off: "mdi:power", heat: "mdi:fire", cool: "mdi:snowflake",
  heat_cool: "mdi:autorenew", auto: "mdi:autorenew",
  dry: "mdi:water-percent", fan_only: "mdi:fan",
};
const HVAC_LABELS = {
  off: "Off", heat: "Chauffer", cool: "Refroidir",
  heat_cool: "Auto", auto: "Auto", dry: "Déshu.", fan_only: "Ventil.",
};
const HVAC_COLORS = {
  off: "#6c757d",
  heat: "#ff6b35",
  cool: "#4d8bff",
  heat_cool: "#45b7af",
  auto: "#45b7af",
  dry: "#efc439",
  fan_only: "#b1c1c0",
};

const SECTION_COLORS = {
  status: "#4d8bff",   // bleu — état actuel
  auto:   "#28a745",   // vert — automatisation
  config: "#fd7e14",   // orange — configuration (action user)
};


class DelormejClimateCard extends HTMLElement {
  setConfig(config) {
    if (!config?.zone) throw new Error("Required: `zone` (e.g. 'rdc')");
    this._config = config;
    this._zone = config.zone;
    this._variant = this.constructor.widgetVariant || config.widget || config.variant || "full";
    this._split = this._variant !== "full";
    const fallbackTitles = {
      status: "État actuel",
      pilotage: "Pilotage & état",
      manual: "Commande manuelle",
      profiles: "Profils",
      sessions: "Sessions",
      full: this._capitalize(config.zone),
    };
    this._title = config.title || fallbackTitles[this._variant] || this._capitalize(config.zone);
    this._climateEntity = config.climate_entity || null;
    this._optimisticSession = null;
    this._rendered = false;
    this._electricityPrice = this._resolveElectricityPrice(config);
    this._maxSessions = Number(config.max_sessions) > 0 ? Number(config.max_sessions) : 5;
    this._showAllSessions = false;
  }
  static getStubConfig() { return { type: "custom:climate-manager-card", zone: "rdc" }; }
  getCardSize() {
    // Legacy masonry estimate.
    return ({ status: 3, pilotage: 7, manual: 5, profiles: 6, sessions: 6 })[this._variant] || 12;
  }
  getGridOptions() {
    // Home Assistant Sections dashboards use grid options, not just
    // getCardSize(). Without this, HA can reserve a huge empty tile around
    // compact split widgets on mobile.
    return ({
      status:   { columns: 12, rows: 3, min_rows: 2 },
      // Height follows the content: the sessions list grows with « Afficher plus ».
      pilotage: { columns: 12, rows: "auto" },
      manual:   { columns: 12, rows: 5, min_rows: 4 },
      profiles: { columns: 12, rows: 6, min_rows: 5 },
      sessions: { columns: 12, rows: "auto" },
    })[this._variant] || { columns: 12, rows: 10, min_rows: 6 };
  }

  _ent(kind, suffix) { return `${kind}.climate_manager_${this._zone}_${suffix}`; }

  _ids() {
    return {
      state: this._ent("sensor", "state"),
      regime: this._ent("sensor", "regime"),
      roomTemp: this._ent("sensor", "zone_temperature"),
      setpointSent: this._ent("sensor", "setpoint_sent"),
      modeSelect: this._ent("select", "mode"),
      powerSelect: this._ent("select", "power"),
      fanIntensitySelect: this._ent("select", "fan_intensity"),
      heatStart: this._ent("number", "heat_start_threshold"),
      heatStop: this._ent("number", "heat_stop_threshold"),
      coolStart: this._ent("number", "cool_start_threshold"),
      coolStop: this._ent("number", "cool_stop_threshold"),
      stabDuration: this._ent("number", "stabilization_duration"),
      cooldownDuration: this._ent("number", "cooldown_duration"),
      boostBtn: this._ent("button", "boost_15_min"),
    };
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._rendered) { this._render(); this._rendered = true; }
    this._update();
  }

  /* =================================================================== render */

  _render() {
    const card = document.createElement("ha-card");
    card.classList.add("dc-card", `dc-widget-${this._variant}`);
    if (this._split) card.classList.add("dc-split-widget");
    const style = document.createElement("style");
    style.textContent = STYLES;
    card.appendChild(style);
    const body = document.createElement("div");
    body.innerHTML = TEMPLATE;
    card.appendChild(body);
    this.appendChild(card);

    const titleEl = this.querySelector('[data-bind="title-text"]');
    if (titleEl) titleEl.textContent = this._title;
    const subEl = this.querySelector('[data-bind="subtitle"]');
    if (subEl) subEl.textContent = this._climateEntity || "";

    this._wireUp();
  }

  _wireUp() {
    const ids = this._ids();
    const $ = (sel) => this.querySelector(`[data-bind="${sel}"]`);

    // Mode pilotage
    $("mode").querySelectorAll("button").forEach((b) => {
      b.addEventListener("click", () => this._call("select", "select_option",
        { entity_id: ids.modeSelect, option: b.dataset.mode }));
    });
    // Quick actions
    $("boost-btn").addEventListener("click", () =>
      this._call("button", "press", { entity_id: ids.boostBtn }));
    $("resume-btn").addEventListener("click", () =>
      this._call("climate_manager", "reset_override", { zone_id: this._zone }));
    // Force start (visible only when idle/cooldown/etc.)
    $("force-cool-btn").addEventListener("click", () =>
      this._call("climate_manager", "force_start", { zone_id: this._zone, direction: "cool" }));
    $("force-heat-btn").addEventListener("click", () =>
      this._call("climate_manager", "force_start", { zone_id: this._zone, direction: "heat" }));

    // Manual clim controls
    if (this._climateEntity) {
      $("hvac-modes").addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-hvac]");
        if (!btn) return;
        this._call("climate", "set_hvac_mode",
          { entity_id: this._climateEntity, hvac_mode: btn.dataset.hvac });
      });
      $("sp-dec").addEventListener("click", () => this._bumpSetpoint(-1));
      $("sp-inc").addEventListener("click", () => this._bumpSetpoint(+1));
      $("fan-select").addEventListener("change", (e) =>
        this._call("climate", "set_fan_mode",
          { entity_id: this._climateEntity, fan_mode: e.target.value }));
      $("swing-select").addEventListener("change", (e) =>
        this._call("climate", "set_swing_mode",
          { entity_id: this._climateEntity, swing_mode: e.target.value }));
    }

    // Technical details are intentionally available only during an active cycle.
    $("details-toggle").addEventListener("click", (e) => {
      if ($("details-toggle").classList.contains("no-details")) e.preventDefault();
    });

    // Profiles — single delegate on the list, plus "add" button
    // Profiles are read-only here: settings live in the « Climat » panel.

    // Session actions
    const sessionModifyBtn = $("session-modify-btn");
    if (sessionModifyBtn) sessionModifyBtn.addEventListener("click", () => this._openSessionModifyModal());
    const sessionExtendBtn = $("session-extend-btn");
    if (sessionExtendBtn) sessionExtendBtn.addEventListener("click", () => {
      this._call("climate_manager", "extend_session", { zone_id: this._zone, hours: 1 });
    });
    const sessionCancelBtn = $("session-cancel-btn");
    if (sessionCancelBtn) sessionCancelBtn.addEventListener("click", () => {
      if (confirm("Arrêter la session en cours ?")) {
        this._call("climate_manager", "cancel_session", { zone_id: this._zone });
      }
    });
    const cyclesList = $("cycles-list");
    if (cyclesList) cyclesList.addEventListener("click", (e) => this._onCycleClick(e));
  }

  /** Equipment of the operating mode that serve this zone, and what each one does now. */
  _updateSources(attrs, dir, cycleActive) {
    const el = this.querySelector('[data-bind="sources"]');
    if (!el) return;
    // Power and fan only mean something while the zone's heat pump runs.
    const hpEngaged = (attrs.sources || []).some((s) => s.kind === "heat_pump" && s.engaged);
    const hasPlant = (attrs.sources || []).some((s) => s.kind === "central");
    this.querySelectorAll("[data-hp-only]").forEach((f) => { f.style.display = hasPlant && !hpEngaged ? "none" : ""; });
    this.querySelector(".dc-session-inline-controls")?.classList.toggle("no-hp", hasPlant && !hpEngaged);
    const sources = (attrs.sources || []).filter((s) => s.in_mode);
    if (!sources.length) { el.innerHTML = ""; el.style.display = "none"; return; }
    el.style.display = "";
    const verb = dir === "cool" ? "refroidit" : "chauffe";
    const icon = (s) => (s.kind === "heat_pump" ? "mdi:air-conditioner" : "mdi:water-boiler");
    el.innerHTML = sources.map((s) => {
      const on = cycleActive && s.engaged;
      const label = s.enabled === false ? "hors service" : on ? (s.running || s.kind !== "central" ? verb : "démarre") : s.running ? "en marche" : "au repos";
      return `<span class="dc-source ${on ? "on" : ""}"><ha-icon icon="${icon(s)}"></ha-icon><b>${s.name}</b><span>${label}</span></span>`;
    }).join("");
  }

  _bumpSetpoint(dir) {
    if (!this._climateEntity || !this._hass) return;
    const clim = this._hass.states[this._climateEntity];
    if (!clim) return;
    const cur = parseFloat(clim.attributes.temperature);
    const step = parseFloat(clim.attributes.target_temp_step) || 0.5;
    if (Number.isNaN(cur)) return;
    const next = Math.round((cur + dir * step) * 2) / 2;
    this._call("climate", "set_temperature",
      { entity_id: this._climateEntity, temperature: next });
  }

  /* =================================================================== session block + modals */

  _stateAttrs() {
    const stateObj = this._hass?.states[this._ent("sensor", "state")];
    return stateObj?.attributes || {};
  }

  /**
   * Rendu state-driven du bloc Actions. Boutons pleine largeur, stacké
   * verticalement, labels clairs. Une zone "primaire" et une zone "secondaire"
   * séparées par un divider discret. Pas de mur de boutons : ce qui n'a pas
   * de sens dans l'état courant n'est pas affiché.
   */
  _updateActionsBlock(stateVal, attrs) {
    const block = this.querySelector('[data-bind="actions-block"]');
    if (!block) return;
    // Every equipment serving this zone is out of service: nothing runs here.
    const srcs = (attrs.sources || []).filter((s) => s.in_mode);
    const isOff = srcs.length > 0 && srcs.every((s) => s.enabled === false);
    const inOverride = !!attrs.in_override;
    const hasSession = !!attrs.session;
    const isWindow = stateVal === "window_open";

    const btn = (variant, icon, label, dataAction) => `
      <button class="dc-action-btn ${variant}" data-action="${dataAction}">
        <ha-icon icon="${icon}"></ha-icon>
        <span>${label}</span>
      </button>`;
    const info = (icon, text) => `
      <div class="dc-action-info">
        <ha-icon icon="${icon}"></ha-icon>
        <span>${text}</span>
      </div>`;

    let primary = [];
    let secondary = [];

    if (isWindow) {
      const n = attrs.windows_open || 1;
      primary.push(info(
        "mdi:window-open-variant",
        n > 1 ? `${n} fenêtres ouvertes : reprise automatique à la fermeture.`
              : "Fenêtre ouverte : reprise automatique à la fermeture.",
      ));
    } else if (inOverride) {
      const until = attrs.override_until_at
        ? ` (auto à ${new Date(attrs.override_until_at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })})`
        : "";
      primary.push(info("mdi:account-hard-hat", `Tu as la main en mode manuel${until}.`));
      primary.push(btn("primary", "mdi:restore", "Reprendre le pilotage auto", "resume-auto"));
      secondary.push(btn("secondary-line", "mdi:tune-variant", "Contrôle direct de la clim", "open-manual"));
    } else if (isOff) {
      const names = srcs.map((s) => s.name).join(" et ");
      primary.push(info("mdi:power-plug-off-outline", `${names} hors service : rien ne démarre seul ici.`));
      secondary.push(btn("secondary-line", "mdi:tune-variant", "Contrôle direct de la clim", "open-manual"));
    } else if (hasSession) {
      primary.push(btn("danger", "mdi:stop-circle-outline", "Arrêter la session", "session-cancel"));
      secondary.push(btn("secondary-line", "mdi:tune-variant", "Contrôle direct de la clim", "open-manual"));
    } else if (!attrs.operating_mode) {
      // House mode « Arrêt »: a session would not start anything.
      primary.push(info("mdi:power", "Mode Arrêt : choisis un mode pour lancer une session."));
      secondary.push(btn("secondary-line", "mdi:tune-variant", "Contrôle direct de la clim", "open-manual"));
    } else {
      // IDLE en auto, pas de session
      primary.push(btn("primary", "mdi:play-circle", "Démarrer une session", "session-start"));
      primary.push(btn("secondary", "mdi:fan", "Ventilation 45 min", "session-fan"));
      secondary.push(btn("secondary-line", "mdi:tune-variant", "Contrôle direct de la clim", "open-manual"));
    }

    const primaryHtml = `<div class="dc-actions-primary">${primary.join("")}</div>`;
    const secondaryHtml = secondary.length
      ? `<div class="dc-actions-secondary">${secondary.join("")}</div>`
      : "";
    block.innerHTML = primaryHtml + secondaryHtml;
    block.querySelectorAll("[data-action]").forEach((el) => {
      el.addEventListener("click", (e) => this._onActionClick(e));
    });
  }

  _onActionClick(e) {
    const a = e.currentTarget.dataset.action;
    if (a === "session-start") return this._startDefaultSession();
    if (a === "session-fan") {
      return this._call("climate_manager", "start_fan_session", { zone_id: this._zone });
    }
    if (a === "session-modify") return this._openSessionModifyModal();
    if (a === "session-extend") {
      return this._extendSessionHours(1);
    }
    if (a === "session-cancel") {
      if (!confirm("Arrêter la session en cours ?")) return;
      return this._call("climate_manager", "cancel_session", { zone_id: this._zone });
    }
    if (a === "resume-auto") {
      return this._call("climate_manager", "reset_override", { zone_id: this._zone });
    }
    if (a === "open-manual") return this._openManualControlModal();
  }

  /**
   * Modal de contrôle direct de la clim. Toutes les actions ici envoient
   * directement vers climate.* — le mécanisme override du module détecte
   * automatiquement les changements non-tracked et bascule en
   * MANUAL_OVERRIDE_FREE / TIMED.
   */
  _openManualControlModal() {
    if (!this._climateEntity) {
      alert("Aucune entité climate configurée pour cette carte.");
      return;
    }
    const clim = this._hass?.states[this._climateEntity];
    if (!clim) {
      alert("Entité climate indisponible.");
      return;
    }
    const cur = clim;
    const hvacModes = (cur.attributes.hvac_modes || ["off","cool","heat","auto"]);
    const fanModes = cur.attributes.fan_modes || [];
    const swingModes = cur.attributes.swing_modes || [];
    const curMode = cur.state;
    const curSetpoint = cur.attributes.temperature;
    const curFan = cur.attributes.fan_mode;
    const curSwing = cur.attributes.swing_mode;

    const modeLabels = {
      off: "Off", cool: "Cool", heat: "Heat", auto: "Auto",
      heat_cool: "Auto", dry: "Déshu.", fan_only: "Vent.",
    };
    this._openModal(`
      <h2 class="dc-modal-title">Contrôle direct de la clim</h2>
      <div class="dc-modal-form">
        <div class="dc-modal-field">
          <label>Mode</label>
          <div class="dc-manual-modes">
            ${hvacModes.map(m => `
              <button class="dc-manual-mode ${m === curMode ? "active" : ""}" data-action="set-mode" data-mode="${m}">
                ${modeLabels[m] || m}
              </button>
            `).join("")}
          </div>
        </div>
        <div class="dc-modal-field">
          <label>Consigne</label>
          <div class="dc-manual-setpoint">
            <button class="dc-manual-step" data-action="sp-dec">−</button>
            <div class="dc-manual-spval">${curSetpoint != null ? curSetpoint : "—"}<span>°C</span></div>
            <button class="dc-manual-step" data-action="sp-inc">+</button>
          </div>
        </div>
        ${fanModes.length ? `
          <div class="dc-modal-field">
            <label>Ventilation</label>
            <select data-field="fan_mode">
              ${fanModes.map(f => `<option value="${f}" ${f === curFan ? "selected" : ""}>${f}</option>`).join("")}
            </select>
          </div>
        ` : ""}
        ${swingModes.length ? `
          <div class="dc-modal-field">
            <label>Swing</label>
            <select data-field="swing_mode">
              ${swingModes.map(s => `<option value="${s}" ${s === curSwing ? "selected" : ""}>${s}</option>`).join("")}
            </select>
          </div>
        ` : ""}
        <span class="dc-modal-hint">Tout changement déclenche un override manuel — l'auto reprendra après la durée d'override configurée.</span>
        <div class="dc-modal-actions">
          <button class="dc-btn" data-bind="modal-cancel">Fermer</button>
        </div>
      </div>
    `);
    const m = this._modalEl;
    m.querySelector('[data-bind="modal-cancel"]').addEventListener("click", () => this._closeModal());
    // Mode buttons
    m.querySelectorAll('[data-action="set-mode"]').forEach((el) => {
      el.addEventListener("click", () => {
        this._call("climate", "set_hvac_mode", {
          entity_id: this._climateEntity,
          hvac_mode: el.dataset.mode,
        });
      });
    });
    // Setpoint +/-
    const dec = m.querySelector('[data-action="sp-dec"]');
    const inc = m.querySelector('[data-action="sp-inc"]');
    if (dec) dec.addEventListener("click", () => this._bumpSetpoint(-1));
    if (inc) inc.addEventListener("click", () => this._bumpSetpoint(+1));
    // Fan
    const fanSel = m.querySelector('[data-field="fan_mode"]');
    if (fanSel) fanSel.addEventListener("change", (e) => {
      this._call("climate", "set_fan_mode", {
        entity_id: this._climateEntity, fan_mode: e.target.value,
      });
    });
    // Swing
    const swSel = m.querySelector('[data-field="swing_mode"]');
    if (swSel) swSel.addEventListener("change", (e) => {
      this._call("climate", "set_swing_mode", {
        entity_id: this._climateEntity, swing_mode: e.target.value,
      });
    });
  }

  _updateSessionBlock(attrs) {
    const strip = this.querySelector('[data-bind="session-strip"]');
    if (!strip) return;
    let session = attrs.session;
    const now = Date.now() / 1000;
    if (this._optimisticSession) {
      if (session && this._optimisticSession.until > now) {
        session = { ...session, ...this._optimisticSession.patch };
      } else if (!session || this._optimisticSession.until <= now) {
        this._optimisticSession = null;
      }
    }
    if (!session) {
      strip.style.display = "none";
      return;
    }
    strip.style.display = "";
    const $ = (k) => this.querySelector(`[data-bind="${k}"]`);
    const isFanOnly = (session.mode || session.session_mode) === "fan_only";
    const modeLabel = isFanOnly
      ? "Session ventilation"
      : ((session.mode || session.session_mode) === "heat" ? "Session chauffage" : "Session refroidissement");
    const parent = session.parent_profile_name || (session.manual ? "Manuelle" : "—");
    const parentLabel = session.manual ? `Manuel · ${parent}` : parent;

    $("session-parent").textContent = `${modeLabel} · ${parentLabel}`;
    $("session-power-fan").textContent =
      `${this._capitalize(session.power || "—")} · Vent. ${this._capitalize(session.fan_intensity || "—")}`;
    $("session-started").textContent = session.started_ts
      ? this._fmtElapsed(Date.now() / 1000 - session.started_ts).replace(/^il y a\s+/, "")
      : "—";
    $("session-max-end").textContent = session.max_end_ts
      ? this._fmtTimeFromTs(session.max_end_ts)
      : "—";
    const startTemp = Number(session.start_temperature);
    let currentTemp = Number(session.current_temperature);
    if (!Number.isFinite(currentTemp)) {
      const roomText = this.querySelector('[data-bind="room-temp"]')?.textContent;
      currentTemp = Number(String(roomText || "").replace(",", "."));
    }
    let deltaTemp = Number(session.delta_temperature);
    if (!Number.isFinite(deltaTemp) && Number.isFinite(startTemp) && Number.isFinite(currentTemp)) {
      deltaTemp = (session.mode || session.session_mode) === "heat"
        ? currentTemp - startTemp
        : startTemp - currentTemp;
    }
    const gain = Number.isFinite(deltaTemp)
      ? `${deltaTemp >= 0 ? "+" : ""}${deltaTemp.toFixed(1)}°`
      : this._fmtSessionGain(session);
    const rate = Number.isFinite(Number(session.rate_per_10min))
      ? `${Number(session.rate_per_10min) >= 0 ? "+" : ""}${Number(session.rate_per_10min).toFixed(2)}°/10 min`
      : "—";
    const startCur = (Number.isFinite(startTemp) && Number.isFinite(currentTemp))
      ? `${this._fmtTemp(startTemp)}° → ${this._fmtTemp(currentTemp)}°`
      : "—";
    $("session-gain").textContent = gain;
    $("session-rate").textContent = rate;
    $("session-start-current").textContent = startCur;
    const deltaValue = $("session-delta-value");
    if (deltaValue) deltaValue.textContent = gain;
    const deltaPath = $("session-delta-path");
    if (deltaPath) deltaPath.textContent = startCur !== "—" ? startCur : "Depuis le départ";

    const targetWrap = $("session-target-control");
    const targetValue = $("session-target-value");
    if (targetWrap) targetWrap.style.display = isFanOnly ? "none" : "";
    if (targetValue) targetValue.textContent = session.target != null ? `${this._fmtTemp(session.target)}°` : "—";
    const endValue = $("session-end-value");
    if (endValue) endValue.textContent = session.max_end_ts ? this._fmtTimeFromTs(session.max_end_ts) : "—";
    this._updateSessionChips(session);

    const cutoffRow = $("session-cutoff-row");
    if (session.target_cutoff != null) {
      cutoffRow.style.display = "";
      $("session-cutoff").textContent = this._fmtTempUnit(session.target_cutoff);
    } else {
      cutoffRow.style.display = "none";
    }
    const banners = $("session-banners");
    banners.innerHTML = "";
    if (session.kickstart_until_ts && session.kickstart_until_ts > Date.now() / 1000) {
      const remaining = Math.round((session.kickstart_until_ts - Date.now() / 1000) / 60);
      banners.innerHTML += `
        <div class="dc-session-banner">
          <ha-icon icon="mdi:rocket-launch"></ha-icon>
          Kickstart actif — bascule régulière dans ${remaining} min
        </div>`;
    }
    if (session.cutoff_held_since_ts && session.target_cutoff != null) {
      const heldFor = Math.round((Date.now() / 1000 - session.cutoff_held_since_ts) / 60);
      banners.innerHTML += `
        <div class="dc-session-banner">
          <ha-icon icon="mdi:timer-sand"></ha-icon>
          Coupure atteinte — confirmé depuis ${heldFor} min
        </div>`;
    }
    if (!strip.dataset.controlsWired) {
      strip.dataset.controlsWired = "1";
      strip.addEventListener("click", (e) => this._onSessionInlineClick(e));
    }
  }

  _updateSessionChips(session) {
    const setActive = (kind, value) => {
      this.querySelectorAll(`[data-session-${kind}]`).forEach((btn) => {
        btn.classList.toggle("active", btn.dataset[`session${kind[0].toUpperCase()}${kind.slice(1)}`] === value);
      });
    };
    setActive("power", session.power || "normal");
    setActive("fan", session.fan_intensity || "normal");
  }

  _onSessionInlineClick(e) {
    const btn = e.target.closest("button[data-session-action], button[data-session-power], button[data-session-fan]");
    if (!btn) return;
    const session = this._stateAttrs().session;
    if (!session) return;
    if (btn.dataset.sessionAction === "target-dec") return this._bumpSessionTarget(-0.5);
    if (btn.dataset.sessionAction === "target-inc") return this._bumpSessionTarget(0.5);
    if (btn.dataset.sessionAction === "end-dec") return this._extendSessionHours(-1);
    if (btn.dataset.sessionAction === "end-inc") return this._extendSessionHours(1);
    if (btn.dataset.sessionAction === "cancel") {
      if (!confirm("Arrêter la session en cours ?")) return;
      this._optimisticSession = null;
      return this._call("climate_manager", "cancel_session", { zone_id: this._zone });
    }
    if (btn.dataset.sessionPower) return this._updateSessionInline({ power: btn.dataset.sessionPower });
    if (btn.dataset.sessionFan) return this._updateSessionInline({ fan_intensity: btn.dataset.sessionFan });
  }

  _updateSessionInline(patch) {
    const session = this._stateAttrs().session;
    if (!session) return;
    this._optimisticSession = { patch, until: Date.now() / 1000 + 8 };
    this._updateSessionBlock(this._stateAttrs());
    return this._call("climate_manager", "update_session", { zone_id: this._zone, ...patch });
  }

  _bumpSessionTarget(delta) {
    const session = this._stateAttrs().session;
    if (!session || session.target == null) return;
    const next = Math.round((Number(session.target) + delta) * 2) / 2;
    return this._updateSessionInline({ target: next });
  }

  _extendSessionHours(hours) {
    const session = this._stateAttrs().session;
    if (session && session.max_end_ts) {
      this._optimisticSession = {
        patch: { max_end_ts: Math.max(Date.now() / 1000 + 5 * 60, session.max_end_ts + hours * 3600) },
        until: Date.now() / 1000 + 8,
      };
      this._updateSessionBlock(this._stateAttrs());
    }
    return this._call("climate_manager", "extend_session", { zone_id: this._zone, hours });
  }

  _startDefaultSession() {
    const attrs = this._stateAttrs();
    const profiles = Array.isArray(attrs.profiles) ? attrs.profiles : [];
    let inherit = profiles.find((p) => p.name === attrs.active_profile_name);
    if (!inherit && profiles.length > 0) inherit = profiles[0];
    inherit = inherit || { mode: "cool", target: 25, power: "normal", fan_intensity: "doux" };
    const mode = inherit.mode || "cool";
    const inheritedTarget = Number(inherit.target);
    // Une session manuelle de chauffage vise le confort, même si le profil
    // actif est le profil Absent à 18 °C.
    const target = mode === "heat"
      ? Math.max(Number.isFinite(inheritedTarget) ? inheritedTarget : 21, 21)
      : (Number.isFinite(inheritedTarget) ? inheritedTarget : 25);
    const defaultEnd = new Date();
    defaultEnd.setHours(23, 59, 0, 0);
    if (defaultEnd.getTime() <= Date.now() + 5 * 60 * 1000) defaultEnd.setTime(Date.now() + 4 * 3600 * 1000);
    const data = {
      zone_id: this._zone,
      mode,
      target,
      max_end_ts: defaultEnd.getTime() / 1000,
      power: inherit.power || "normal",
      fan_intensity: inherit.fan_intensity || "doux",
    };
    if (inherit.target_cutoff != null) data.target_cutoff = inherit.target_cutoff;
    return this._call("climate_manager", "start_session", data);
  }

  _renderSessionSensors(session) {
    const list = this.querySelector('[data-bind="session-sensors"]');
    if (!list) return;
    const sensors = Array.isArray(session.sensors) ? session.sensors : [];
    const available = sensors.filter((s) => s && s.current != null);
    if (!available.length) {
      list.style.display = "none";
      list.innerHTML = "";
      return;
    }
    list.style.display = "";
    list.innerHTML = available.map((s) => {
      const delta = Number(s.delta);
      const deltaTxt = Number.isFinite(delta)
        ? `${delta >= 0 ? "+" : ""}${delta.toFixed(1)}°`
        : "—";
      const dist = Number(s.distance_from_average);
      const distTxt = Number.isFinite(dist) && Math.abs(dist) >= 0.1
        ? `moy ${dist > 0 ? "+" : ""}${dist.toFixed(1)}°`
        : "moy ≈";
      const trendClass = delta > 0.1 ? "good" : (delta < -0.1 ? "bad" : "stable");
      const averageClass = Number.isFinite(dist)
        ? (dist > 0.15 ? "above" : (dist < -0.15 ? "below" : "average"))
        : "average";
      return `
        <div class="dc-session-sensor ${trendClass} ${averageClass}">
          <span class="name">${this._escapeHTML(this._compactSensorName(s.name || s.entity_id || "Capteur"))}</span>
          <span class="temp">${this._fmtTemp(s.current)}°</span>
          <span class="delta">${deltaTxt}</span>
          <span class="dist">${distTxt}</span>
        </div>`;
    }).join("");
  }

  _compactSensorName(name) {
    let label = String(name || "Capteur");
    label = label.replace(/^sensor\./i, "");
    label = label.replace(/_/g, " ");
    label = label.replace(/^capteur\s+(de\s+)?temp[ée]rature\s+/i, "");
    label = label.replace(/\s+(temp[ée]rature|temperature|temp)\s*$/i, "");
    label = label.replace(/\bchambre\b/ig, "Ch.");
    label = label.replace(/\bsalle de bain\b/ig, "SDB");
    label = label.replace(/\bbureau\b/ig, "Bureau");
    label = label.replace(/\belina\b/ig, "Elina");
    label = label.replace(/\bami\b/ig, "ami");
    label = label.replace(/\s+/g, " ").trim();
    return label || "Capteur";
  }

  _fmtSessionGain(session) {
    const gain = Number(session.delta_temperature);
    if (!Number.isFinite(gain)) return "—";
    return `${gain >= 0 ? "+" : ""}${gain.toFixed(1)}°`;
  }

  _openModal(html) {
    this._closeModal();
    // On append à document.body (et pas à `this`) parce que HA met les cartes
    // dans des conteneurs avec transform/will-change qui cassent position:fixed.
    // En contrepartie, les styles .dc-modal* sont injectés dans un <style>
    // attaché à document.head pour être globalement disponibles.
    this._ensureModalStyles();
    const m = document.createElement("div");
    m.className = "dc-modal-backdrop";
    m.innerHTML = `
      <div class="dc-modal" role="dialog" aria-modal="true">
        <button class="dc-modal-close" data-bind="modal-close" aria-label="Fermer">×</button>
        ${html}
      </div>
    `;
    m.addEventListener("click", (e) => {
      if (e.target === m) this._closeModal();
    });
    m.querySelector('[data-bind="modal-close"]').addEventListener("click", () => this._closeModal());
    this._escListener = (e) => { if (e.key === "Escape") this._closeModal(); };
    document.addEventListener("keydown", this._escListener);
    document.body.appendChild(m);
    this._modalEl = m;
    // Auto-focus le premier input
    const firstInput = m.querySelector("input, select");
    if (firstInput) setTimeout(() => firstInput.focus(), 50);
  }

  _ensureModalStyles() {
    // Idempotent : injecte un <style> global avec les règles modal, une seule
    // fois pour toute la page (toutes les cartes climate-manager partagent).
    if (document.getElementById("cm-modal-styles")) return;
    const style = document.createElement("style");
    style.id = "cm-modal-styles";
    style.textContent = MODAL_STYLES;
    document.head.appendChild(style);
  }

  _closeModal() {
    if (this._modalEl) {
      this._modalEl.remove();
      this._modalEl = null;
    }
    if (this._escListener) {
      document.removeEventListener("keydown", this._escListener);
      this._escListener = null;
    }
    // Si un profil "nouveau" était en attente d'édition et n'a pas été sauvé,
    // on l'abandonne (l'utilisateur a cancel/escape).
    this._pendingNewProfile = null;
  }

  _openSessionModifyModal() {
    const attrs = this._stateAttrs();
    const s = attrs.session;
    if (!s) return;
    const maxEndLocal = s.max_end_ts ? this._fmtDatetimeLocal(s.max_end_ts) : "";
    this._openModal(`
      <h2 class="dc-modal-title">Modifier la session</h2>
      <div class="dc-modal-form" data-bind="session-modify-form">
        <div class="dc-modal-pair">
          <div class="dc-modal-field">
            <label>Cible (°C)</label>
            <input type="number" step="0.5" data-field="target" value="${s.target ?? ""}">
          </div>
          <div class="dc-modal-field">
            <label>Coupure (°C, vide = aucune)</label>
            <input type="number" step="0.5" data-field="target_cutoff" value="${s.target_cutoff ?? ""}">
          </div>
        </div>
        <div class="dc-modal-pair">
          <div class="dc-modal-field">
            <label>Puissance</label>
            <select data-field="power">
              ${["doux","normal","agressif"].map(o => `<option value="${o}" ${s.power===o?"selected":""}>${this._capitalize(o)}</option>`).join("")}
            </select>
          </div>
          <div class="dc-modal-field">
            <label>Ventilation</label>
            <select data-field="fan_intensity">
              ${["doux","normal","fort"].map(o => `<option value="${o}" ${s.fan_intensity===o?"selected":""}>${this._capitalize(o)}</option>`).join("")}
            </select>
          </div>
        </div>
        <div class="dc-modal-field">
          <label>Fin maximale</label>
          <input type="datetime-local" data-field="max_end" value="${maxEndLocal}">
          <span class="dc-modal-hint">La session se termine à cette heure quoi qu'il arrive.</span>
        </div>
        <div class="dc-modal-actions">
          <button class="dc-btn" data-bind="modal-cancel">Annuler</button>
          <button class="dc-btn dc-btn-primary" data-bind="modal-save">Enregistrer</button>
        </div>
      </div>
    `);
    const form = this._modalEl.querySelector('[data-bind="session-modify-form"]');
    form.querySelector('[data-bind="modal-cancel"]').addEventListener("click", () => this._closeModal());
    form.querySelector('[data-bind="modal-save"]').addEventListener("click", () => this._submitSessionModify(form));
  }

  _submitSessionModify(form) {
    const get = (f) => form.querySelector(`[data-field="${f}"]`)?.value ?? "";
    const data = { zone_id: this._zone };
    const target = parseFloat(get("target"));
    if (Number.isFinite(target)) data.target = target;
    const cutoffRaw = get("target_cutoff").trim();
    if (cutoffRaw === "") {
      // L'utilisateur veut effacer la coupure
      data.target_cutoff = null;
    } else {
      const c = parseFloat(cutoffRaw);
      if (Number.isFinite(c)) data.target_cutoff = c;
    }
    const pwr = get("power");
    if (pwr) data.power = pwr;
    const fan = get("fan_intensity");
    if (fan) data.fan_intensity = fan;
    const maxEndStr = get("max_end");
    if (maxEndStr) {
      const ts = new Date(maxEndStr).getTime() / 1000;
      if (Number.isFinite(ts)) data.max_end_ts = ts;
    }
    this._call("climate_manager", "update_session", data);
    this._closeModal();
  }

  _openSessionStartModal() {
    const attrs = this._stateAttrs();
    // Hérite du profil "actif" (ou du premier profil de la cascade) si pas de session
    const profiles = Array.isArray(attrs.profiles) ? attrs.profiles : [];
    let inherit = profiles.find((p) => p.name === attrs.active_profile_name);
    if (!inherit && profiles.length > 0) inherit = profiles[0];
    inherit = inherit || { mode: "cool", target: 24.5, power: "normal", fan_intensity: "normal" };
    // max_end_ts : 23:59 par défaut
    const defaultEnd = new Date();
    defaultEnd.setHours(23, 59, 0, 0);
    const maxEndLocal = this._fmtDatetimeLocalDate(defaultEnd);
    this._openModal(`
      <h2 class="dc-modal-title">Démarrer une session</h2>
      <div class="dc-modal-form" data-bind="session-start-form">
        <div class="dc-modal-pair">
          <div class="dc-modal-field">
            <label>Mode</label>
            <select data-field="mode">
              <option value="cool" ${inherit.mode==="cool"?"selected":""}>Refroidissement</option>
              <option value="heat" ${inherit.mode==="heat"?"selected":""}>Chauffage</option>
            </select>
          </div>
          <div class="dc-modal-field">
            <label>Cible (°C)</label>
            <input type="number" step="0.5" data-field="target" value="${inherit.target ?? 24.5}">
          </div>
        </div>
        <div class="dc-modal-pair">
          <div class="dc-modal-field">
            <label>Coupure (°C, vide = aucune)</label>
            <input type="number" step="0.5" data-field="target_cutoff" value="">
          </div>
          <div class="dc-modal-field">
            <label>Fin maximale</label>
            <input type="datetime-local" data-field="max_end" value="${maxEndLocal}">
          </div>
        </div>
        <div class="dc-modal-pair">
          <div class="dc-modal-field">
            <label>Puissance</label>
            <select data-field="power">
              ${["doux","normal","agressif"].map(o => `<option value="${o}" ${inherit.power===o?"selected":""}>${this._capitalize(o)}</option>`).join("")}
            </select>
          </div>
          <div class="dc-modal-field">
            <label>Ventilation</label>
            <select data-field="fan_intensity">
              ${["doux","normal","fort"].map(o => `<option value="${o}" ${inherit.fan_intensity===o?"selected":""}>${this._capitalize(o)}</option>`).join("")}
            </select>
          </div>
        </div>
        <span class="dc-modal-hint">Pré-rempli depuis ${attrs.active_profile_name ? `le profil <b>${attrs.active_profile_name}</b>` : "le premier profil de la cascade"}. Modifie ce que tu veux avant de valider.</span>
        <div class="dc-modal-actions">
          <button class="dc-btn" data-bind="modal-cancel">Annuler</button>
          <button class="dc-btn dc-btn-primary" data-bind="modal-save">Démarrer</button>
        </div>
      </div>
    `);
    const form = this._modalEl.querySelector('[data-bind="session-start-form"]');
    form.querySelector('[data-bind="modal-cancel"]').addEventListener("click", () => this._closeModal());
    form.querySelector('[data-bind="modal-save"]').addEventListener("click", () => this._submitSessionStart(form, attrs.active_profile_name));
  }

  _submitSessionStart(form, parentProfileName) {
    const get = (f) => form.querySelector(`[data-field="${f}"]`)?.value ?? "";
    const data = { zone_id: this._zone };
    data.mode = get("mode") || "cool";
    const target = parseFloat(get("target"));
    data.target = Number.isFinite(target) ? target : (data.mode === "cool" ? 24.5 : 21);
    const cutoffRaw = get("target_cutoff").trim();
    if (cutoffRaw) {
      const c = parseFloat(cutoffRaw);
      if (Number.isFinite(c)) data.target_cutoff = c;
    }
    const maxEndStr = get("max_end");
    if (maxEndStr) {
      const ts = new Date(maxEndStr).getTime() / 1000;
      if (Number.isFinite(ts)) data.max_end_ts = ts;
    } else {
      // Default : +4h
      data.max_end_ts = Date.now() / 1000 + 4 * 3600;
    }
    data.power = get("power") || "normal";
    data.fan_intensity = get("fan_intensity") || "normal";
    if (parentProfileName) data.parent_profile_name = parentProfileName;
    this._call("climate_manager", "start_session", data);
    this._closeModal();
  }

  _fmtElapsed(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "—";
    const min = Math.round(seconds / 60);
    if (min < 1) return "à l'instant";
    if (min < 60) return `il y a ${min} min`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return `il y a ${h}h${m.toString().padStart(2, "0")}`;
  }

  _fmtDatetimeLocal(epochSec) {
    const d = new Date(epochSec * 1000);
    return this._fmtDatetimeLocalDate(d);
  }

  _fmtDatetimeLocalDate(d) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /* =================================================================== update */

  _update() {
    if (!this._hass) return;
    const $ = (sel) => this.querySelector(`[data-bind="${sel}"]`);
    const states = this._hass.states;
    const ids = this._ids();
    const get = (eid) => states[eid];

    // ─────────────────── HEADER + STATE BADGE
    const stateObj = get(ids.state);
    const stateVal = stateObj?.state ?? "unknown";
    const meta = STATE_META[stateVal] || { label: stateVal, color: "#8A92A0", icon: "mdi:help-circle", tone: "idle" };
    const badge = $("state-badge");
    badge.style.setProperty("--dc-state-color", meta.color);
    badge.className = `dc-state state-${meta.tone}`;
    badge.style.display = (this._split && stateVal === "idle") ? "none" : "";
    $("state-icon").setAttribute("icon", meta.icon);
    $("state-label").textContent = meta.label;
    const attrs = stateObj?.attributes || {};

    // Header icon bubble — represents the AC device.
    // Active (cool/heat): colored bubble with snowflake/fire icon.
    // Otherwise (off/fan/dry/unknown): neutral bubble with a generic AC icon.
    const climObj0 = this._climateEntity ? get(this._climateEntity) : null;
    const climMode = climObj0?.state || "off";
    const headIco = $("head-icon");
    const headIcoSvg = $("head-icon-ico");
    // The zone heats or cools, whatever the equipment: follow the session direction.
    const zoneAttrs = this._stateAttrs();
    const zoneDir = zoneAttrs.session ? zoneAttrs.direction : null;
    if (climMode === "cool" || zoneDir === "cool") {
      headIcoSvg.setAttribute("icon", "mdi:snowflake");
      headIco.classList.add("active");
      headIco.style.setProperty("--dc-state-color", HVAC_COLORS.cool);
    } else if (climMode === "heat" || zoneDir === "heat") {
      headIcoSvg.setAttribute("icon", "mdi:fire");
      headIco.classList.add("active");
      headIco.style.setProperty("--dc-state-color", HVAC_COLORS.heat);
    } else {
      // Idle / off / fan_only / dry — show the device, not an action button
      headIcoSvg.setAttribute("icon", "mdi:home-thermometer-outline");
      headIco.classList.remove("active");
      headIco.style.removeProperty("--dc-state-color");
    }

    // ─────────────────── SECTION 1: ÉTAT ACTUEL — minimal hero
    $("room-temp").textContent = this._fmtTemp(get(ids.roomTemp)?.state);
    // Target temperature next to room temp, with arrow. The target comes from
    // the active profile (via coordinator). When no profile is active, hide.
    const targetT = attrs.target_temperature;
    const targetEl = $("target-temp");
    if (targetEl) targetEl.textContent = targetT != null ? this._fmtTemp(targetT) : "—";

    // Cool/warm dynamic accent — swaps the whole card's accent var so the
    // hero number, pills, segmented active state, controls all follow.
    const card = this.querySelector("ha-card");
    const dir = attrs.direction;
    const cycleActive = stateVal === "running";
    const detailsToggle = $("details-toggle");
    if (detailsToggle) {
      detailsToggle.classList.toggle("no-details", !cycleActive);
      detailsToggle.title = cycleActive ? "Voir les détails techniques" : "Détails disponibles quand la climatisation tourne";
      if (!cycleActive) detailsToggle.removeAttribute("open");
    }
    const hero = $("hero");
    if (cycleActive && dir === "heat") {
      card?.classList.add("accent-warm");
      hero?.classList.add("active-warm");
      hero?.classList.remove("active-cool");
    } else if (cycleActive && dir === "cool") {
      card?.classList.remove("accent-warm");
      hero?.classList.add("active-cool");
      hero?.classList.remove("active-warm");
    } else {
      card?.classList.toggle("accent-warm", attrs.season === "winter");
      hero?.classList.remove("active-cool", "active-warm");
    }
    hero?.classList.toggle("no-target", targetT == null);

    // Narrative — 1 line that synthesises everything the user needs:
    // current direction + target temp + profile + next schedule transition.
    const nar = this._buildNarrative(stateVal, null, attrs, get, ids);
    const narEl = $("narrative");
    narEl.innerHTML = nar.html;
    narEl.classList.toggle("warn", !!nar.warn);
    narEl.classList.toggle("warm", dir === "heat");

    this._updateSources(attrs, dir, cycleActive);
    this._updateThermalRail(stateVal, attrs, get, ids);
    this._updateSessionBlock(attrs);
    this._updateActionsBlock(stateVal, attrs);

    // Pills — ONLY surface what's not redundant with the narrative or state
    // tag. Windows open is real signal. Override is real signal. Schedule
    // off when it actually matters. Default to nothing.
    const pills = $("status-pills");
    pills.innerHTML = "";

    // Pills only when there's something the badge / banner doesn't already
    // say. Override is already covered by the header badge + the bottom
    // banner — no pill for it.
    if (attrs.schedule_on === false && !attrs.in_override) {
      const nextEvt = attrs.schedule_next_event;
      const nextEvtTxt = nextEvt ? this._fmtTime(nextEvt) : null;
      pills.appendChild(this._pill(
        "mdi:pause-circle-outline",
        nextEvtTxt ? `Reprise ${nextEvtTxt}` : "Hors planning",
        "warn",
      ));
    }
    const wOpen = attrs.windows_open;
    const wTotal = attrs.windows_total;
    if (typeof wTotal === "number" && wTotal > 0 && wOpen > 0) {
      pills.appendChild(this._pill(
        "mdi:window-open",
        `${wOpen} fenêtre${wOpen > 1 ? "s" : ""} ouverte${wOpen > 1 ? "s" : ""}`,
        "warn",
      ));
    }

    // Metrics grid (2x2)
    $("metric-setpoint-sent").textContent = this._fmtTempUnit(get(ids.setpointSent)?.state);
    const climObj = this._climateEntity ? get(this._climateEntity) : null;
    $("metric-clim-setpoint").textContent =
      climObj ? this._fmtTempUnit(climObj.attributes.temperature) : "—";
    $("metric-clim-sonde").textContent =
      climObj ? this._fmtTempUnit(climObj.attributes.current_temperature) : "—";

    // Override row
    const overrideUntil = attrs.override_until_at;
    const overrideRow = $("override-row");
    if (overrideUntil) {
      overrideRow.style.display = "";
      $("override-until-val").textContent = this._fmtTime(overrideUntil);
    } else {
      overrideRow.style.display = "none";
    }

    // ─────────────────── SECTION 3: PILOTAGE
    const currentMode = get(ids.modeSelect)?.state;
    $("mode").querySelectorAll("button").forEach((b) =>
      b.classList.toggle("active", b.dataset.mode === currentMode));

    const inOverride = attrs.in_override === true;
    const resumeBtn = $("resume-btn");
    resumeBtn.disabled = !inOverride;
    resumeBtn.title = inOverride ? "Annule l'override en cours" : "Aucun override en cours";

    // Force-start row : only meaningful when the zone is currently not running
    // AND the underlying clim actually supports the offered direction(s).
    const canForceStart = ["idle", "cooldown", "schedule_off", "window_open"].includes(stateVal);
    const supportsCool = attrs.supports_cool !== false;
    const supportsHeat = attrs.supports_heat !== false;
    const forceRow = this.querySelector(".dc-force-row");
    if (forceRow) {
      forceRow.style.display = canForceStart && (supportsCool || supportsHeat) ? "" : "none";
      const coolBtn = $("force-cool-btn");
      const heatBtn = $("force-heat-btn");
      coolBtn.style.display = supportsCool ? "" : "none";
      heatBtn.style.display = supportsHeat ? "" : "none";
      // Single button → make it span the full row width
      const single = (supportsCool ? 1 : 0) + (supportsHeat ? 1 : 0) === 1;
      forceRow.querySelector(".dc-force-actions")
        .style.gridTemplateColumns = single ? "1fr" : "1fr 1fr";
    }

    // SECTION 4 (Commande manuelle) supprimée — désormais via modal
    // déclenché par l'action « Contrôle direct clim ». Le bloc legacy reste
    // hidden dans le DOM pour ne pas casser le wireUp.

    // ─────────────────── SECTION 5: SESSIONS RÉCENTES
    this._renderCycleHistory(attrs);
  }

  _renderHvacModes(container, clim) {
    const modes = clim.attributes.hvac_modes || ["off", "cool", "heat", "auto"];
    const current = clim.state;
    const sig = modes.join(",") + "|" + current;
    if (container.dataset.sig === sig) return;
    container.dataset.sig = sig;
    container.innerHTML = "";
    for (const m of modes) {
      const btn = document.createElement("button");
      btn.dataset.hvac = m;
      btn.title = HVAC_LABELS[m] || m;
      btn.classList.toggle("active", m === current);
      if (m === current) btn.style.setProperty("--hvac-color", HVAC_COLORS[m] || "var(--primary-color)");
      const wrap = document.createElement("div");
      const iconWrap = document.createElement("div");
      iconWrap.className = "ha-icon-wrap";
      const ic = document.createElement("ha-icon");
      ic.setAttribute("icon", HVAC_ICONS[m] || "mdi:dots-horizontal");
      iconWrap.appendChild(ic);
      const lbl = document.createElement("span");
      lbl.textContent = HVAC_LABELS[m] || m;
      wrap.appendChild(iconWrap);
      wrap.appendChild(lbl);
      btn.appendChild(wrap);
      container.appendChild(btn);
    }
  }

  _renderSelectOptions(select, options, current) {
    options = options || [];
    if (select.dataset.options !== options.join(",")) {
      select.innerHTML = "";
      for (const o of options) {
        const opt = document.createElement("option");
        opt.value = o;
        opt.textContent = this._capitalize(o);
        select.appendChild(opt);
      }
      select.dataset.options = options.join(",");
    }
    if (current && select.value !== current) select.value = current;
  }

  /* =================================================================== narrative */

  _sessionNarrativeDelta(session, roomTemp, dir) {
    if (!session) return "";
    const start = Number(session.start_temperature);
    let current = Number(session.current_temperature);
    if (!Number.isFinite(current)) current = Number(roomTemp);
    let delta = Number(session.delta_temperature);
    if (!Number.isFinite(delta) && Number.isFinite(start) && Number.isFinite(current)) {
      delta = dir === "heat" ? current - start : start - current;
    }
    if (!Number.isFinite(delta)) return "";
    const verb = dir === "heat" ? (delta >= 0 ? "gagné" : "perdu") : (delta >= 0 ? "perdu" : "repris");
    return ` On a ${verb} <span class="accent">${Math.abs(delta).toFixed(1)}°C</span> depuis le départ.`;
  }

  _buildNarrative(state, regime, attrs, get, ids) {
    const dir = attrs.direction;
    const target = attrs.target_temperature;
    const targetSpan = (t) => `<span class="target">${this._fmtTemp(t)}°C</span>`;
    const verb = dir === "heat" ? "Chauffage" : "Refroidissement";

    if (state === "idle") {
      const profiles = Array.isArray(attrs.profiles) ? attrs.profiles : [];
      const active = profiles.find((p) => p && p.name === attrs.active_profile_name) || null;
      const room = parseFloat(get(ids.roomTemp)?.state);

      if (!active) {
        return { html: "Aucun profil actif sur ce créneau.", warn: false };
      }
      const seuil = parseFloat(active.seuil_demarrage);
      const isCool = active.mode === "cool";
      const cmp = isCool ? "dépasse" : "descend sous";
      let hint = "";
      if (!Number.isNaN(room) && !Number.isNaN(seuil)) {
        const d = isCool ? (seuil - room) : (room - seuil);
        if (d > 0) hint = ` <span class="until">(encore ${d.toFixed(1)}°C)</span>`;
      }
      const verb = isCool ? "refroidissement" : "chauffage";
      return { html: `Démarre le ${verb} dès que la pièce ${cmp} ${this._fmtTemp(seuil)}°C.${hint}`, warn: false };
    }
    if (state === "starting")
      return { html: `Démarrage ${dir === "heat" ? "chauffage" : "refroidissement"} vers ${targetSpan(target)}.`, warn: false };
    if (state === "running") {
      const room = parseFloat(get(ids.roomTemp)?.state);
      const targetText = target != null ? `, on va vers ${targetSpan(target)}` : "";
      const deltaText = this._sessionNarrativeDelta(attrs.session, room, dir);
      const tempText = Number.isFinite(room)
        ? `Actuellement il fait <span class="target">${this._fmtTemp(room)}°C</span>${targetText}.${deltaText}`
        : `${verb} en cours${target != null ? ` vers ${targetSpan(target)}` : ""}.${deltaText}`;
      if (regime === "boost") {
        return { html: `Boost ${dir === "heat" ? "chauffage" : "refroidissement"}. ${tempText}`, warn: false };
      }
      return { html: tempText, warn: false };
    }
    if (state === "stabilizing") {
      const until = attrs.stabilization_ends_at;
      const t = until ? ` jusqu'à <span class="until">${this._fmtTime(until)}</span>` : "";
      return { html: `Stabilisation à ${targetSpan(target)}${t}.`, warn: false };
    }
    if (state === "cooldown") {
      const until = attrs.cooldown_ends_at;
      const t = until ? ` jusqu'à <span class="until">${this._fmtTime(until)}</span>` : "";
      return { html: `Pause anti-rebond${t}.`, warn: false };
    }
    // Conditions de pause / override : la badge état + la zone dédiée
    // en dessous portent déjà l'info, narrative redondante → vide.
    if (state === "schedule_off") return { html: "", warn: false };
    if (state === "manual_override_timed") return { html: "", warn: false };
    if (state === "manual_override_free") return { html: "", warn: false };
    if (state === "window_open") return { html: "", warn: false };
    return { html: "", warn: false };
  }

  _updateThermalRail(stateVal, attrs, get, ids) {
    const wrap = this.querySelector('[data-bind="rail-wrap"]');
    const fill = this.querySelector('[data-bind="rail-fill"]');
    const targetEl = this.querySelector('[data-bind="rail-target"]');
    const cursor = this.querySelector('[data-bind="rail-cursor"]');
    const cursorVal = this.querySelector('[data-bind="rail-cursor-val"]');
    const boundLeft = this.querySelector('[data-bind="rail-bound-left"]');
    const boundRight = this.querySelector('[data-bind="rail-bound-right"]');
    if (!wrap || !fill || !targetEl || !cursor) return;

    const roomTemp = parseFloat(get(ids.roomTemp)?.state);
    const profiles = Array.isArray(attrs.profiles) ? attrs.profiles : [];
    const activeName = attrs.active_profile_name;
    const active = profiles.find((p) => p && p.name === activeName) || profiles[0];

    // Resolve direction + thresholds. Direction comes from coordinator; fall
    // back to the active profile's mode.
    let dir = attrs.direction; // 'cool' | 'heat' | null
    let startT, endT; // start = where the cycle would begin; end = the cible
    if (active) {
      startT = parseFloat(active.seuil_demarrage);
      endT = parseFloat(active.target);
      if (!dir) dir = active.mode || "cool";
      if (Number.isNaN(startT)) startT = null;
      if (Number.isNaN(endT)) endT = null;
    }

    if (startT == null || endT == null) {
      // No profile / no thresholds → just hide the rail content
      wrap.classList.add("no-rail");
      return;
    }
    wrap.classList.remove("no-rail");

    // Wrap classes — direction-aware coloring + idle dim
    const idle = !["starting", "running", "stabilizing"].includes(stateVal);
    wrap.classList.toggle("warm", dir === "heat");
    wrap.classList.toggle("idle", idle);

    // Map a temperature to a [0..100] position on the rail. The rail's LEFT
    // edge represents `startT`, the RIGHT edge represents `endT`. For cool,
    // startT > endT (rail descends left→right); for heat, startT < endT.
    const mapPct = (t) => {
      if (t == null || Number.isNaN(t) || startT === endT) return null;
      let pct = ((t - startT) / (endT - startT)) * 100;
      pct = Math.max(0, Math.min(100, pct));
      return pct;
    };

    // Bounds labels: left = start, right = target — formatted as readouts
    if (boundLeft) boundLeft.textContent = `${this._fmtTemp(startT)}°`;
    if (boundRight) boundRight.textContent = `${this._fmtTemp(endT)}°`;

    // Target marker — always at 100% (rail's right edge by definition).
    // Visually offset slightly so it's not at the very edge.
    targetEl.style.left = "100%";
    targetEl.setAttribute("data-label", "CIBLE");

    // Cursor position based on current room T°
    const roomPct = mapPct(roomTemp);
    if (roomPct == null) {
      cursor.style.left = "0";
      if (cursorVal) cursorVal.textContent = "—";
      fill.style.width = "0";
      return;
    }
    cursor.style.left = `${roomPct}%`;
    if (cursorVal) cursorVal.textContent = this._fmtTemp(roomTemp);

    // Fill: from rail-start (0%) up to current cursor (covers the journey already done)
    fill.style.left = "0";
    fill.style.width = `${roomPct}%`;
  }

  _updateTimeline(state, attrs, get, ids) {
    const $ = (sel) => this.querySelector(`[data-bind="${sel}"]`);
    const block = $("timeline");
    if (!block) return;

    const active = state === "starting" || state === "running" || state === "stabilizing";
    const startedAt = attrs.cycle_started_at;
    if (!active || !startedAt) {
      block.style.display = "none";
      return;
    }
    block.style.display = "";

    const startMs = Date.parse(startedAt);
    const elapsedMin = Math.max(0, Math.round((Date.now() - startMs) / 60000));
    const target = attrs.target_temperature;

    // Fetch (or reuse cached) history of the room temp sensor since cycle start.
    this._ensureHistoryData(ids.roomTemp, startMs, Date.now()).then((points) => {
      this._renderSpark($("spark"), points, target, attrs.direction);
      // timeline-text supprimé : doublonne le strip session « Démarrée il y a X min »
      const txtEl = $("timeline-text");
      if (txtEl) txtEl.textContent = "";
    });
  }

  _renderSpark(el, points, target, direction) {
    if (!el) return;
    if (!points || points.length < 2) {
      el.innerHTML = "";
      return;
    }
    const W = 280, H = 56, padX = 4, padY = 6;
    const xs = points.map(p => p.ms);
    const ys = points.map(p => p.t);
    const xMin = xs[0], xMax = Math.max(xs[xs.length - 1], xs[0] + 60_000);
    const tValues = [...ys];
    const targetNum = parseFloat(target);
    if (!Number.isNaN(targetNum)) tValues.push(targetNum);
    let yMin = Math.min(...tValues) - 0.3;
    let yMax = Math.max(...tValues) + 0.3;
    if (yMax - yMin < 1) { yMax = yMin + 1; }
    const sx = (x) => padX + ((x - xMin) / (xMax - xMin)) * (W - 2 * padX);
    const sy = (y) => padY + (1 - (y - yMin) / (yMax - yMin)) * (H - 2 * padY);

    const stroke = direction === "heat" ? "#ff6b35" : "#4d8bff";
    const path = points.map((p, i) =>
      `${i === 0 ? "M" : "L"}${sx(p.ms).toFixed(1)},${sy(p.t).toFixed(1)}`
    ).join(" ");

    let targetLine = "";
    if (!Number.isNaN(targetNum)) {
      const ty = sy(targetNum).toFixed(1);
      targetLine =
        `<line x1="${padX}" y1="${ty}" x2="${W - padX}" y2="${ty}" `
        + `stroke="#fd9853" stroke-width="1" stroke-dasharray="3 3" opacity="0.7"/>`;
    }

    const last = points[points.length - 1];
    const lastDot =
      `<circle cx="${sx(last.ms).toFixed(1)}" cy="${sy(last.t).toFixed(1)}" `
      + `r="2.5" fill="${stroke}"/>`;

    el.innerHTML =
      `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" `
      + `style="width:100%;height:${H}px;display:block">`
      + targetLine
      + `<path d="${path}" fill="none" stroke="${stroke}" stroke-width="1.6" `
      + `stroke-linejoin="round" stroke-linecap="round"/>`
      + lastDot
      + `</svg>`;
  }

  _deltaText(points, currentT) {
    if (!points || points.length === 0 || Number.isNaN(currentT)) return null;
    const startT = points[0].t;
    const d = currentT - startT;
    if (Math.abs(d) < 0.1) return "stable";
    const sign = d > 0 ? "+" : "−";
    return `${sign}${Math.abs(d).toFixed(1)}°C`;
  }

  /* =================================================================== helpers */

  _pill(icon, text, cls = "neutral") {
    const div = document.createElement("div");
    div.className = `dc-pill dc-pill--${cls}`;
    div.innerHTML = `<ha-icon icon="${icon}"></ha-icon><span>${this._escapeHTML(text)}</span>`;
    return div;
  }

  _call(domain, service, data) {
    if (!this._hass) return Promise.resolve();
    const err = this.querySelector('[data-bind="error"]');
    if (err) err.textContent = "";
    return this._hass.callService(domain, service, data)
      .then(() => {
        // HA push state usually arrives alone; this local refresh makes optimistic
        // session controls feel instant even before the websocket catches up.
        this._update();
      })
      .catch((e) => {
        if (err) {
          err.textContent = `${domain}.${service} : ${e?.message || e}`;
          setTimeout(() => (err.textContent = ""), 4500);
        }
        throw e;
      });
  }
  _fmtTemp(v) { if (v == null || v === "unknown" || v === "unavailable") return "—";
    const f = parseFloat(v); return Number.isNaN(f) ? "—" : f.toFixed(1); }
  _fmtTempUnit(v) { const t = this._fmtTemp(v); return t === "—" ? "—" : `${t} °C`; }
  _fmtTime(iso) { try { return new Date(iso).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }); } catch { return iso; } }
  _fmtTimeFromTs(ts) {
    if (ts == null) return "—";
    try {
      return new Date(ts * 1000).toLocaleTimeString("fr-FR",
        { hour: "2-digit", minute: "2-digit" });
    } catch { return "—"; }
  }
  _fmtDuration(minutes) {
    if (minutes == null) return "—";
    const total = Math.round(minutes);
    const h = Math.floor(total / 60);
    const m = total % 60;
    if (h === 0) return `${m} min`;
    return `${h}h ${m.toString().padStart(2, "0")}`;
  }

  /* =================================================================== cycles */

  _renderCycleHistory(attrs) {
    const list = this.querySelector('[data-bind="cycles-list"]');
    const empty = this.querySelector('[data-bind="cycles-empty"]');
    const cycles = Array.isArray(attrs.sessions) ? attrs.sessions : [];
    this._cyclesForDetails = [];
    if (cycles.length === 0) {
      empty.style.display = "";
      list.innerHTML = "";
      list.dataset.sig = "";
      return;
    }
    empty.style.display = "none";
    // Newest first (server gives oldest-first)
    const newest = [...cycles].reverse();
    this._cyclesForDetails = newest;
    const shown = this._showAllSessions ? newest : newest.slice(0, this._maxSessions);
    const hidden = newest.length - shown.length;
    const sig = JSON.stringify(newest) + `|price:${this._electricityPrice ?? ""}|all:${this._showAllSessions}`;
    if (list.dataset.sig === sig) return;
    list.dataset.sig = sig;
    list.innerHTML = shown.map((c, idx) => this._buildCycleRow(c, idx)).join("")
      + (hidden > 0
        ? `<button class="dc-cycles-more" data-cycles-more>Afficher ${hidden} session${hidden > 1 ? "s" : ""} de plus</button>`
        : (this._showAllSessions && newest.length > this._maxSessions ? `<button class="dc-cycles-more" data-cycles-more>Réduire</button>` : ""));
  }

  _buildCycleRow(c, idx) {
    const tStart = this._fmtTimeFromTs(c.start_ts);
    const tEnd = this._fmtTimeFromTs(c.end_ts);
    const duration = this._fmtDuration(c.duration_min);
    const profile = c.profile_name || c.profile_at_start || c.profile_at_end || "Session";
    const dayLabel = this._fmtRelativeDayLabel(c.start_ts);
    const fullDate = this._fmtDateLabel(c.start_ts);
    const reason = this._cycleEndReasonMeta(c.end_reason);
    const mode = this._sessionModeMeta(c.session_mode);
    const delta = this._fmtCycleDelta(c);
    const energy = this._sessionEnergyMeta(c);
    const tempLine = this._fmtCycleTempLine(c);
    return `
      <button class="dc-cycle-row" data-cycle-idx="${idx}" aria-label="Détails session ${this._escapeHTML(profile)}">
        <div class="dc-cycle-date">
          <span class="rel">${dayLabel}</span>
          <span class="date">${fullDate}</span>
        </div>
        <div class="dc-cycle-main">
          <div class="dc-cycle-top">
            <div>
              <div class="dc-cycle-times">${tStart} → <span class="end">${tEnd}</span></div>
              <div class="dc-cycle-meta">
                <span class="pill"><ha-icon icon="${mode.icon}"></ha-icon>${mode.label}</span>
                <span>${this._escapeHTML(profile)}</span>
                <span>${reason.label}</span>
              </div>
            </div>
            <div class="dc-cycle-duration">
              ${duration}
              <span class="sub">${delta}</span>
            </div>
          </div>
          <div class="dc-cycle-bottom">
            <span>${tempLine}</span>
            <span class="energy ${energy.cost ? "has-cost" : ""}">${energy.label}</span>
          </div>
        </div>
        <ha-icon class="chevron" icon="mdi:chevron-right"></ha-icon>
      </button>
    `;
  }

  _onCycleClick(e) {
    if (e.target.closest("[data-cycles-more]")) {
      this._showAllSessions = !this._showAllSessions;
      const attrs = this._hass?.states?.[this._ids().state]?.attributes;
      if (attrs) this._renderCycleHistory(attrs);
      return;
    }
    const row = e.target.closest(".dc-cycle-row[data-cycle-idx]");
    if (!row) return;
    const idx = Number(row.dataset.cycleIdx);
    const cycle = this._cyclesForDetails?.[idx];
    if (cycle) this._openCycleDetailModal(cycle);
  }

  async _openCycleDetailModal(c) {
    const title = c.profile_name || c.profile_at_start || "Session";
    const reason = this._cycleEndReasonMeta(c.end_reason);
    const mode = this._sessionModeMeta(c.session_mode);
    const energy = this._sessionEnergyMeta(c);
    const metrics = [
      ["Durée", this._fmtDuration(c.duration_min)],
      ["Temp. zone", this._fmtCycleTempLine(c)],
      ["Delta zone", this._fmtCycleDelta(c)],
      ["Conso", energy.kwh || "—"],
      ...energy.detail.map((d) => [d.label, d.value]),
      ["Coût", energy.cost || "—"],
      ["Fin", reason.label],
    ];
    this._openModal(`
      <h2 class="dc-modal-title">${this._escapeHTML(title)}</h2>
      <div class="dc-session-detail-head">
        <span><ha-icon icon="${mode.icon}"></ha-icon>${mode.label}</span>
        <span>${this._fmtDateTimeRange(c)}</span>
      </div>
      <div class="dc-detail-grid">
        ${metrics.map(([k, v]) => `<div><span>${k}</span><strong>${v}</strong></div>`).join("")}
      </div>
      <h3 class="dc-detail-subtitle">Évolution moyenne</h3>
      <div class="dc-detail-chart" data-bind="cycle-detail-chart">${this._buildCycleSparkline(c)}</div>
      <h3 class="dc-detail-subtitle">Pièces liées</h3>
      <div class="dc-detail-rooms" data-bind="cycle-detail-rooms">Chargement…</div>
      <p class="dc-detail-note">${this._cycleDataQualityNote(c, energy)}</p>
    `);
    await this._hydrateCycleDetail(c);
  }

  async _hydrateCycleDetail(c) {
    if (!this._modalEl || !this._hass || c.start_ts == null || c.end_ts == null) return;
    const chart = this._modalEl.querySelector('[data-bind="cycle-detail-chart"]');
    const rooms = this._modalEl.querySelector('[data-bind="cycle-detail-rooms"]');
    const ids = this._ids();
    const startMs = c.start_ts * 1000;
    const endMs = c.end_ts * 1000;
    const direction = this._cycleDirection(c);
    const avgPoints = await this._ensureHistoryData(ids.roomTemp, startMs, endMs);
    if (avgPoints && avgPoints.length >= 2) this._renderSpark(chart, avgPoints, null, direction);

    const sensorIds = this._sessionTemperatureSensorIds(c);
    if (!rooms) return;
    if (!sensorIds.length) {
      rooms.innerHTML = `<div class="dc-detail-empty">Aucun capteur pièce historisable pour cette session.</div>`;
      return;
    }
    const rows = await Promise.all(sensorIds.map(async (sid) => {
      const points = await this._ensureHistoryData(sid, startMs, endMs);
      const start = this._firstHistoryValue(points) ?? this._num(c.sensor_start_temperatures?.[sid]);
      const end = this._lastHistoryValue(points) ?? this._num(c.sensor_end_temperatures?.[sid]);
      const delta = (Number.isFinite(start) && Number.isFinite(end)) ? end - start : null;
      return { sid, start, end, delta };
    }));
    rooms.innerHTML = rows.map((r) => `
      <div class="dc-detail-room">
        <span class="name">${this._escapeHTML(this._compactSensorName(this._sensorFriendlyName(r.sid)))}</span>
        <span class="temps">${this._fmtMaybeTemp(r.start)} → ${this._fmtMaybeTemp(r.end)}</span>
        <strong>${this._fmtSignedTempDelta(r.delta)}</strong>
      </div>
    `).join("");
  }

  _sessionTemperatureSensorIds(c) {
    const starts = c.sensor_start_temperatures && typeof c.sensor_start_temperatures === "object"
      ? Object.keys(c.sensor_start_temperatures)
      : [];
    const ends = c.sensor_end_temperatures && typeof c.sensor_end_temperatures === "object"
      ? Object.keys(c.sensor_end_temperatures)
      : [];
    const attrs = this._stateAttrs();
    const configured = Array.isArray(attrs.temperature_sensors) ? attrs.temperature_sensors : [];
    return [...new Set([...starts, ...ends, ...configured])].filter(Boolean);
  }

  _sensorFriendlyName(entityId) {
    return this._hass?.states?.[entityId]?.attributes?.friendly_name || entityId;
  }

  _firstHistoryValue(points) {
    const p = Array.isArray(points) ? points.find((x) => Number.isFinite(x.t)) : null;
    return p ? p.t : null;
  }

  _lastHistoryValue(points) {
    if (!Array.isArray(points)) return null;
    for (let i = points.length - 1; i >= 0; i--) if (Number.isFinite(points[i].t)) return points[i].t;
    return null;
  }

  _num(v) {
    if (v == null || v === "unknown" || v === "unavailable") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  _fmtMaybeTemp(v) {
    return Number.isFinite(v) ? `${v.toFixed(1)}°` : "—";
  }

  _fmtSignedTempDelta(v) {
    if (!Number.isFinite(v)) return "—";
    if (Math.abs(v) < 0.05) return "0.0°";
    return `${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}°`;
  }

  _fmtCycleDelta(c) {
    const d = this._num(c.delta_temperature);
    if (Number.isFinite(d)) return this._fmtSignedTempDelta(c.session_mode === "cool" ? -Math.abs(d) : d);
    const s = this._num(c.start_temperature ?? c.temp_start);
    const e = this._num(c.end_temperature ?? c.temp_end);
    if (!Number.isFinite(s) || !Number.isFinite(e)) return "Δ —";
    return this._fmtSignedTempDelta(e - s);
  }

  _fmtCycleTempLine(c) {
    const s = this._num(c.start_temperature ?? c.temp_start);
    const e = this._num(c.end_temperature ?? c.temp_end);
    if (!Number.isFinite(s) || !Number.isFinite(e)) return "Température —";
    return `${s.toFixed(1)}° → ${e.toFixed(1)}°`;
  }

  _sessionEnergyMeta(c) {
    const kwhNum = this._num(c.kwh_consumed);
    const fmt = (n) => `${Number(n).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kWh`;
    const kwh = Number.isFinite(kwhNum) ? fmt(kwhNum) : null;
    const storedCost = this._num(c.cost_eur ?? c.eur_cost ?? c.cost);
    const price = this._num(c.price_eur_per_kwh) ?? this._electricityPrice;
    const costNum = Number.isFinite(storedCost)
      ? storedCost
      : (Number.isFinite(kwhNum) && Number.isFinite(price) ? kwhNum * price : null);
    const cost = Number.isFinite(costNum)
      ? `${costNum.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`
      : null;
    // Per equipment (0.28+): « Gaz · Chaudière », « Électricité · Clim RDC ».
    const detail = (c.energy_detail || []).length > 1 ? c.energy_detail.map((d) => ({
      label: `${d.energy === "gas" ? "Gaz" : "Électricité"} · ${this._escapeHTML(d.name)}`,
      value: fmt(d.kwh),
    })) : [];
    const kinds = new Set((c.energy_detail || []).filter((d) => d.kwh > 0).map((d) => d.energy));
    const tag = kinds.size === 1 ? (kinds.has("gas") ? " gaz" : "") : "";
    return {
      kwh: kwh && tag ? `${kwh}${tag}` : kwh,
      cost,
      detail,
      label: [kwh && tag ? `${kwh}${tag}` : kwh, cost].filter(Boolean).join(" · ") || "Conso —",
    };
  }

  _resolveElectricityPrice(config) {
    const candidates = [
      config?.electricity_price_eur_per_kwh,
      config?.price_eur_per_kwh,
      config?.electricity_price,
      config?.energy_price,
    ];
    for (const v of candidates) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    // Conservative default used only for display estimation when the card has kWh.
    return 0.20;
  }

  _cycleDataQualityNote(c, energy) {
    if (!energy.kwh) return "Conso indisponible : aucun compteur d'énergie n'a remonté de valeur pour cette session.";
    if (c.energy_detail) return "Coût estimé avec le tarif de chaque appareil (Climat > Installation).";
    if (!energy.cost) return "Coût indisponible : tarif €/kWh non configuré.";
    return `Coût estimé avec ${((this._num(c.price_eur_per_kwh) ?? this._electricityPrice) || 0).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 4 })} €/kWh.`;
  }

  _fmtDateLabel(ts) {
    if (ts == null) return "";
    return new Date(ts * 1000).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" });
  }

  _fmtRelativeDayLabel(ts) {
    if (ts == null) return "";
    const now = new Date();
    const d = new Date(ts * 1000);
    const startOfDay = (date) => {
      const c = new Date(date);
      c.setHours(0, 0, 0, 0);
      return c.getTime();
    };
    const dayDiff = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);
    if (dayDiff === 0) return "Aujourd’hui";
    if (dayDiff === 1) return "Hier";
    return `Il y a ${dayDiff} jours`;
  }

  _fmtDateTimeRange(c) {
    return `${this._fmtRelativeDayLabel(c.start_ts)} · ${this._fmtTimeFromTs(c.start_ts)} → ${this._fmtTimeFromTs(c.end_ts)}`;
  }

  _sessionModeMeta(mode) {
    switch (mode) {
      case "heat": return { icon: "mdi:fire", label: "Chauffage" };
      case "fan_only": return { icon: "mdi:fan", label: "Ventilation" };
      case "dry": return { icon: "mdi:water-percent", label: "Déshumidification" };
      case "cool":
      default: return { icon: "mdi:snowflake", label: "Refroidissement" };
    }
  }

  _cycleDirection(c) {
    if (c.session_mode === "heat") return "heat";
    const s = parseFloat(c.temp_start ?? c.start_temperature);
    const e = parseFloat(c.temp_end ?? c.end_temperature);
    if (!Number.isNaN(s) && !Number.isNaN(e)) return e >= s ? "heat" : "cool";
    return "cool";
  }

  _buildCycleSparkline(c) {
    const tS = parseFloat(c.start_temperature ?? c.temp_start);
    const tE = parseFloat(c.end_temperature ?? c.temp_end);
    const tM = parseFloat(c.temp_min ?? Math.min(tS, tE));
    if ([tS, tE, tM].some((v) => Number.isNaN(v))) {
      return `<svg viewBox="0 0 100 22" preserveAspectRatio="none"></svg>`;
    }
    const tMax = Math.max(tS, tE);
    const tMin = Math.min(tM, tS, tE);
    const range = Math.max(0.5, tMax - tMin);
    const y = (t) => 2 + (1 - (t - tMin) / range) * 18;
    const x0 = 2, x1 = 50, x2 = 98;
    const y0 = y(tS), y1 = y(tM), y2 = y(tE);
    const cp1x = (x0 + x1) / 2, cp1y = y0;
    const cp2x = (x1 + x2) / 2, cp2y = y2;
    const d = `M${x0} ${y0} Q ${cp1x} ${cp1y}, ${x1} ${y1} Q ${cp2x} ${cp2y}, ${x2} ${y2}`;
    return `
      <svg viewBox="0 0 100 22" preserveAspectRatio="none">
        <path d="${d}" fill="none" stroke="currentColor" stroke-width="1.4"
              stroke-linecap="round" opacity="0.85"/>
        <circle cx="${x0}" cy="${y0}" r="1.6" fill="currentColor"/>
        <circle cx="${x1}" cy="${y1}" r="1.6" fill="currentColor" opacity="0.5"/>
        <circle cx="${x2}" cy="${y2}" r="1.6" fill="currentColor"/>
      </svg>
    `;
  }

  _cycleEndReasonMeta(reason) {
    switch (reason) {
      case "stabilization_complete":
        return { icon: "mdi:check-circle", klass: "success", label: "Stabilisation terminée" };
      case "natural_end":
        return { icon: "mdi:stop-circle", klass: "", label: "Fin naturelle" };
      case "schedule_ended":
        return { icon: "mdi:calendar-clock", klass: "", label: "Fin de plage horaire" };
      case "window_opened":
        return { icon: "mdi:window-open", klass: "warn", label: "Fenêtre ouverte" };
      case "user_override":
        return { icon: "mdi:hand-back-right", klass: "warn", label: "Override utilisateur" };
      case "user_canceled":
      case "mode_off":
        return { icon: "mdi:power", klass: "warn", label: "Arrêt manuel" };
      case "max_end_reached":
        return { icon: "mdi:timer-check", klass: "", label: "Fin programmée" };
      case "profile_change":
        return { icon: "mdi:account-switch", klass: "", label: "Changement de profil" };
      case "no_active_profile":
        return { icon: "mdi:calendar-remove", klass: "", label: "Aucun profil actif" };
      case "safety_temperature_limit":
        return { icon: "mdi:shield-alert", klass: "warn", label: "Limite de sécurité atteinte" };
      case "zone_temperature_unavailable":
        return { icon: "mdi:thermometer-alert", klass: "warn", label: "Température de zone indisponible" };
      case "climate_temperature_unavailable":
        return { icon: "mdi:thermometer-alert", klass: "warn", label: "Sonde Daikin indisponible" };
      case "temperature_reached":
        return { icon: "mdi:thermometer-check", klass: "success", label: "Température atteinte" };
      default:
        return { icon: "mdi:circle-small", klass: "", label: reason ? String(reason).replace(/_/g, " ") : "—" };
    }
  }

  _escapeHTML(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }
  _capitalize(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
}


const MODAL_STYLES = `
  .dc-modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    z-index: 10000;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    backdrop-filter: blur(2px);
  }
  .dc-modal-backdrop * { box-sizing: border-box; }
  .dc-modal {
    background: var(--card-background-color, #ffffff);
    color: var(--primary-text-color, #1c1c1c);
    border-radius: 14px;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45);
    width: 100%;
    max-width: 480px;
    max-height: 90vh;
    overflow: auto;
    padding: 22px 22px 18px;
    position: relative;
    font-family: var(--primary-font-family, system-ui, -apple-system, sans-serif);
  }
  .dc-modal-close {
    position: absolute;
    top: 12px;
    right: 14px;
    background: none;
    border: none;
    color: var(--secondary-text-color, #6b6b6b);
    font-size: 24px;
    line-height: 1;
    cursor: pointer;
    padding: 4px 8px;
  }
  .dc-modal-title {
    margin: 0 30px 18px 0;
    font-size: 17px;
    font-weight: 700;
    color: var(--primary-text-color, #1c1c1c);
  }
  .dc-modal-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .dc-modal-field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .dc-modal-field label {
    font-size: 12px;
    font-weight: 600;
    color: var(--secondary-text-color, #6b6b6b);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .dc-modal-field input,
  .dc-modal-field select {
    padding: 12px 14px;
    font-size: 15px;
    font-family: inherit;
    background: var(--secondary-background-color, #f3f3f3);
    color: var(--primary-text-color, #1c1c1c);
    border: 1px solid var(--divider-color, #d8d8d8);
    border-radius: 8px;
  }
  .dc-modal-field input:focus,
  .dc-modal-field select:focus {
    outline: none;
    border-color: var(--primary-color, #2196f3);
  }
  .dc-modal-pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
  .dc-modal-actions {
    display: flex;
    gap: 8px;
    justify-content: flex-end;
    margin-top: 8px;
  }
  .dc-modal-hint {
    font-size: 12px;
    color: var(--secondary-text-color, #6b6b6b);
    line-height: 1.4;
  }
  .dc-modal-advanced {
    border-top: 1px solid var(--divider-color, #e0e0e0);
    padding-top: 12px;
  }
  .dc-modal-advanced summary {
    cursor: pointer;
    padding: 6px 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--secondary-text-color, #6b6b6b);
    user-select: none;
  }
  .dc-modal-advanced[open] summary {
    margin-bottom: 10px;
    color: var(--primary-text-color, #1c1c1c);
  }
  .dc-modal-advanced > .dc-modal-field,
  .dc-modal-advanced > .dc-modal-pair {
    margin-top: 10px;
  }
  /* Boutons dans le modal (clone des règles .dc-btn pour autonomie) */
  .dc-modal .dc-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 10px 16px;
    background: var(--secondary-background-color, #f3f3f3);
    color: var(--primary-text-color, #1c1c1c);
    border: 1px solid var(--divider-color, #d8d8d8);
    border-radius: 8px;
    font-family: inherit;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  .dc-modal .dc-btn:hover {
    border-color: var(--secondary-text-color, #6b6b6b);
  }
  .dc-modal .dc-btn-primary {
    background: var(--primary-color, #2196f3);
    color: var(--text-primary-color, #ffffff);
    border-color: transparent;
  }
  .dc-modal .dc-btn-primary:hover {
    filter: brightness(1.08);
  }
  /* Manual control modal */
  .dc-manual-modes {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(72px, 1fr));
    gap: 6px;
  }
  .dc-manual-mode {
    padding: 10px 8px;
    background: var(--secondary-background-color, #f3f3f3);
    color: var(--primary-text-color, #1c1c1c);
    border: 1px solid var(--divider-color, #d8d8d8);
    border-radius: 8px;
    font-family: inherit;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  .dc-manual-mode.active {
    background: var(--primary-color, #2196f3);
    color: var(--text-primary-color, white);
    border-color: transparent;
  }
  .dc-manual-setpoint {
    display: flex; align-items: center; justify-content: center; gap: 12px;
    padding: 8px;
    background: var(--secondary-background-color, #f3f3f3);
    border-radius: 10px;
  }
  .dc-manual-step {
    width: 44px; height: 44px;
    background: var(--card-background-color, white);
    color: var(--primary-text-color, #1c1c1c);
    border: 1px solid var(--divider-color, #d8d8d8);
    border-radius: 50%;
    font-size: 20px; font-weight: 600;
    cursor: pointer;
  }
  .dc-manual-spval {
    font-size: 28px; font-weight: 600;
    min-width: 110px; text-align: center;
    font-variant-numeric: tabular-nums;
  }
  .dc-manual-spval span {
    font-size: 14px; color: var(--secondary-text-color, #6b6b6b);
    margin-left: 2px;
  }
  /* Session history detail modal */
  .dc-session-detail-head {
    display: flex;
    justify-content: space-between;
    gap: 10px;
    align-items: center;
    color: var(--secondary-text-color, #6b6b6b);
    font-size: 12px;
    margin: -8px 0 14px;
  }
  .dc-session-detail-head span:first-child {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--primary-color, #2196f3);
    font-weight: 700;
  }
  .dc-session-detail-head ha-icon { --mdc-icon-size: 14px; }
  .dc-detail-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    margin-bottom: 16px;
  }
  .dc-detail-grid > div {
    background: var(--secondary-background-color, #f3f3f3);
    border-radius: 10px;
    padding: 10px;
    min-width: 0;
  }
  .dc-detail-grid span {
    display: block;
    color: var(--secondary-text-color, #6b6b6b);
    font-size: 11px;
    margin-bottom: 4px;
  }
  .dc-detail-grid strong {
    display: block;
    color: var(--primary-text-color, #1c1c1c);
    font-size: 14px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .dc-detail-subtitle {
    font-size: 13px;
    margin: 16px 0 8px;
    color: var(--primary-text-color, #1c1c1c);
  }
  .dc-detail-chart {
    height: 74px;
    background: linear-gradient(180deg, rgba(0,188,212,0.13), transparent 72%);
    border-radius: 12px;
    overflow: hidden;
    color: var(--primary-color, #2196f3);
  }
  .dc-detail-chart svg { width: 100%; height: 74px !important; display: block; }
  .dc-detail-rooms {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .dc-detail-room {
    display: grid;
    grid-template-columns: 1fr auto auto;
    gap: 8px;
    align-items: center;
    padding: 9px 0;
    border-bottom: 1px solid var(--divider-color, #e0e0e0);
    font-size: 13px;
  }
  .dc-detail-room:last-child { border-bottom: none; }
  .dc-detail-room .name {
    color: var(--primary-text-color, #1c1c1c);
    font-weight: 600;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dc-detail-room .temps {
    color: var(--secondary-text-color, #6b6b6b);
    font-variant-numeric: tabular-nums;
  }
  .dc-detail-room strong {
    color: var(--primary-text-color, #1c1c1c);
    font-variant-numeric: tabular-nums;
  }
  .dc-detail-note,
  .dc-detail-empty {
    color: var(--secondary-text-color, #6b6b6b);
    font-size: 12px;
    line-height: 1.4;
    margin: 12px 0 0;
  }

`;

const STYLES = `
  /* ─────────────────────────────────────────────────────────────────
     Clean / flat / soft palette — matches bubble-card aesthetic.
     One accent that swaps cool↔warm with the active direction. No
     mono numerals. No bright signal colors. Generous breathing room.
     ───────────────────────────────────────────────────────────────── */
  ha-card.dc-card {
    /* accent — swapped at runtime via --dc-accent (cool by default) */
    --dc-cool: #00BCD4;
    --dc-cool-soft: rgba(0,188,212,0.13);
    --dc-warm: #FF8A65;
    --dc-warm-soft: rgba(255,138,101,0.13);
    --dc-accent: var(--dc-cool);
    --dc-accent-soft: var(--dc-cool-soft);

    /* spacing */
    --dc-pad: 20px;
    --dc-radius: 26px;
    --dc-radius-sm: 16px;
    --dc-radius-pill: 999px;

    /* Light-mode first: Home Assistant dashboards are often white cards. */
    --dc-card-bg: var(--card-background-color, #ffffff);
    --dc-surface: rgba(36,40,50,0.045);
    --dc-surface-strong: rgba(36,40,50,0.07);
    --dc-bg-bubble: rgba(36,40,50,0.045);
    --dc-bg-bubble-strong: rgba(36,40,50,0.07);
    --dc-bg-inset: rgba(36,40,50,0.035);
    --dc-hairline: rgba(36,40,50,0.08);

    /* text */
    --dc-fg: rgba(36,40,50,0.94);
    --dc-muted: rgba(36,40,50,0.58);
    --dc-dim: rgba(36,40,50,0.36);

    /* alerts */
    --dc-warn: #B86F2F;
    --dc-danger: #D05B50;

    background: var(--dc-card-bg);
    color: var(--dc-fg);
    font-family: var(--ha-card-font-family, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Inter', sans-serif);
    font-size: 14px;
    line-height: 1.45;
    padding: 0; overflow: hidden;
    border-radius: var(--ha-card-border-radius, var(--dc-radius));
    border: var(--ha-card-border-width, 1px) solid var(--ha-card-border-color, rgba(36,40,50,0.07));
    box-shadow: var(--ha-card-box-shadow, none);
  }
  /* Do not use prefers-color-scheme here: HA dashboards can force a white
     card while the phone/browser is in dark mode. In that case OS dark-mode
     media queries make the text white on white. Keep this card's own Apple-ish
     light palette stable; dashboards that want dark cards can override these
     CSS vars explicitly. */
  /* When the active cycle is in heating, swap the accent globally */
  ha-card.dc-card.accent-warm {
    --dc-accent: var(--dc-warm);
    --dc-accent-soft: var(--dc-warm-soft);
  }
  ha-card.dc-card * { box-sizing: border-box; }

  /* ============ HEADER ============ */
  .dc-header {
    display: flex; align-items: center; gap: 14px;
    padding: 20px var(--dc-pad) 8px;
  }
  .dc-header .head-icon {
    width: 36px; height: 36px;
    display: flex; align-items: center; justify-content: center;
    flex-shrink: 0;
    color: var(--dc-muted);
    transition: color 0.3s;
  }
  .dc-header .head-icon ha-icon { --mdc-icon-size: 26px; }
  .dc-header .head-icon.active { color: var(--dc-accent); }
  .dc-header .title-block { flex: 1; min-width: 0; }
  .dc-header .title {
    font-size: 18px; font-weight: 600; line-height: 1.2;
    color: var(--dc-fg);
  }
  .dc-header .subtitle {
    font-size: 12px; color: var(--dc-muted);
    margin-top: 3px;
    font-weight: 500;
  }
  /* State chip — soft and small */
  .dc-state {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 5px 11px;
    border-radius: var(--dc-radius-pill);
    font-size: 11px; font-weight: 600;
    color: var(--dc-muted);
    background: var(--dc-surface);
    white-space: nowrap;
  }
  .dc-state::before {
    content: ""; width: 6px; height: 6px; border-radius: 50%;
    background: var(--dc-muted);
    flex-shrink: 0;
  }
  .dc-state.state-active {
    color: var(--dc-accent);
    background: var(--dc-accent-soft);
  }
  .dc-state.state-active::before { background: var(--dc-accent); }
  .dc-state.state-warn { color: var(--dc-warm); background: var(--dc-warm-soft); }
  .dc-state.state-warn::before { background: var(--dc-warm); }
  .dc-state.state-alert { color: var(--dc-danger); background: rgba(229,115,115,0.13); }
  .dc-state.state-alert::before { background: var(--dc-danger); }
  .dc-state ha-icon { display: none; }

  /* ============ SECTIONS ============ */
  .dc-section { padding: 0 var(--dc-pad) 20px; }
  .dc-section:last-of-type { padding-bottom: 24px; }
  .dc-section-head {
    display: flex; align-items: center; gap: 10px;
    margin-bottom: 14px;
  }
  .dc-section-head .head-bubble { display: none; }
  .dc-section-head .lbl {
    font-size: 11px; font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--dc-muted);
    flex-shrink: 0;
  }

  /* ============ §5 SESSIONS RÉCENTES — clean rows ============ */
  .dc-cycles-empty {
    text-align: center;
    color: var(--dc-muted);
    font-size: 13px;
    padding: 18px;
  }
  .dc-cycles-list {
    display: flex; flex-direction: column;
  }
  .dc-cycles-more {
    appearance: none; border: 0; margin: 12px auto 4px; padding: 0 16px; height: 36px; border-radius: 12px;
    background: var(--dc-surface); color: var(--dc-fg); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer;
  }
  .dc-cycles-more:hover { background: var(--dc-surface-strong); }
  .dc-cycle-row {
    width: 100%;
    appearance: none;
    border: 0;
    border-bottom: 1px solid var(--dc-hairline);
    background: transparent;
    color: inherit;
    padding: 13px 0;
    display: grid;
    grid-template-columns: 74px 1fr 18px;
    gap: 10px;
    align-items: center;
    text-align: left;
    cursor: pointer;
    font: inherit;
  }
  .dc-cycle-row:hover { background: color-mix(in srgb, var(--dc-accent-soft), transparent 55%); }
  .dc-cycle-row:last-child { border-bottom: none; }
  .dc-cycle-date .rel {
    display: block;
    color: var(--dc-fg);
    font-size: 12px;
    font-weight: 700;
    line-height: 1.25;
  }
  .dc-cycle-date .date {
    display: block;
    color: var(--dc-muted);
    font-size: 11px;
    line-height: 1.4;
    margin-top: 2px;
  }
  .dc-cycle-main { min-width: 0; display: block; }
  .dc-cycle-top {
    display: flex;
    justify-content: space-between;
    gap: 10px;
    align-items: flex-start;
    margin-bottom: 7px;
  }
  .dc-cycle-times {
    font-size: 13px; color: var(--dc-fg); font-weight: 700;
    line-height: 1.35;
    font-variant-numeric: tabular-nums;
  }
  .dc-cycle-times .end {
    color: var(--dc-muted);
    font-weight: 600;
  }
  .dc-cycle-icon { display: none; }
  .dc-cycle-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 5px 8px;
    align-items: center;
    margin-top: 3px;
    color: var(--dc-muted);
    font-size: 11px;
    line-height: 1.35;
  }
  .dc-cycle-meta .pill {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    color: var(--dc-accent);
    font-weight: 700;
  }
  .dc-cycle-meta ha-icon { --mdc-icon-size: 12px; }
  .dc-cycle-bottom {
    display: flex;
    justify-content: space-between;
    gap: 10px;
    align-items: baseline;
    color: var(--dc-muted);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .dc-cycle-bottom .energy { color: var(--dc-muted); white-space: nowrap; }
  .dc-cycle-bottom .energy.has-cost { color: var(--dc-fg); font-weight: 700; }
  .dc-cycle-spark {
    height: 58px;
    margin: 2px 0 8px;
    color: var(--dc-accent);
    background: linear-gradient(180deg, var(--dc-accent-soft), transparent 70%);
    border-radius: var(--dc-radius-sm);
    overflow: hidden;
  }
  .dc-cycle-spark svg { width: 100%; height: 58px; display: block; }
  .dc-cycle-details { display: none; }
  .dc-cycle-duration {
    font-size: 13px; color: var(--dc-fg); font-weight: 700;
    text-align: right; white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .dc-cycle-duration .sub {
    display: block;
    font-size: 11px; color: var(--dc-muted);
    font-weight: 600;
    margin-top: 1px;
  }
  .dc-cycle-row .chevron {
    color: var(--dc-muted);
    --mdc-icon-size: 18px;
    opacity: 0.65;
  }
  @media (max-width: 420px) {
    .dc-cycle-row { grid-template-columns: 66px 1fr 14px; gap: 8px; }
    .dc-cycle-bottom { display: block; }
    .dc-cycle-bottom .energy { display: block; margin-top: 2px; }
  }

  /* ============ §1 ÉTAT ACTUEL — clean minimal hero ============ */
  .dc-hero {
    padding: 0 0 8px;
    text-align: center;
  }
  .dc-hero-row {
    display: flex; align-items: baseline; justify-content: center;
    gap: 14px; margin-bottom: 8px;
  }
  .dc-hero .room,
  .dc-hero .target-block {
    font-size: 48px; font-weight: 500;
    line-height: 1;
    letter-spacing: -0.02em;
    font-variant-numeric: tabular-nums;
  }
  .dc-hero .room { color: var(--dc-fg); }
  .dc-hero .room .unit,
  .dc-hero .target-block .target-unit {
    font-size: 0.4em; font-weight: 500;
    color: var(--dc-muted);
    margin-left: 2px;
  }
  /* When cooling/heating is active, the hero numbers take the accent */
  .dc-hero.active-cool .room { color: var(--dc-cool); }
  .dc-hero.active-warm .room { color: var(--dc-warm); }
  /* Target is the secondary number — same size as room but muted by default */
  .dc-hero .target-block { color: var(--dc-muted); }
  .dc-hero.active-cool .target-block { color: color-mix(in srgb, var(--dc-cool), transparent 35%); }
  .dc-hero.active-warm .target-block { color: color-mix(in srgb, var(--dc-warm), transparent 35%); }
  /* Arrow sits between, aligned to the digits */
  .dc-hero .arrow {
    font-size: 26px;
    font-weight: 400;
    color: var(--dc-dim);
    line-height: 1;
    transform: translateY(-4px);
  }
  .dc-hero.no-target .arrow,
  .dc-hero.no-target .target-block { display: none; }
  .dc-hero .room-label { display: none; }

  /* ============ Session active (bloc principal) ============ */
  .dc-session {
    margin-top: 12px;
    padding: 14px 16px;
    background: color-mix(in srgb, var(--dc-accent), transparent 88%);
    border-radius: var(--dc-radius-md);
    border: 1px solid color-mix(in srgb, var(--dc-accent), transparent 70%);
  }
  .dc-session-head {
    display: flex; align-items: center; justify-content: space-between;
    margin-bottom: 10px;
  }
  .dc-session-title {
    display: inline-flex; align-items: center; gap: 6px;
    font-size: 12px; font-weight: 700;
    color: var(--dc-fg);
    text-transform: uppercase; letter-spacing: 0.08em;
  }
  .dc-session-title ha-icon { --mdc-icon-size: 16px; color: var(--dc-accent); }
  .dc-session-parent {
    font-size: 12px; color: var(--dc-muted);
    font-style: italic;
  }
  .dc-session-meta {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
    gap: 8px 14px;
    margin-bottom: 10px;
  }
  .dc-session-metric { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
  .dc-session-metric .lbl {
    font-size: 10px; color: var(--dc-dim);
    text-transform: uppercase; letter-spacing: 0.05em;
  }
  .dc-session-metric .val {
    font-size: 14px; font-weight: 600; color: var(--dc-fg);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .dc-session-banners:empty { display: none; }
  .dc-session-banners {
    display: flex; flex-direction: column; gap: 4px;
    margin-bottom: 10px;
  }
  .dc-session-banner {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 6px 10px;
    background: var(--dc-surface);
    border-radius: var(--dc-radius-sm);
    font-size: 12px; color: var(--dc-muted);
  }
  .dc-session-banner ha-icon { --mdc-icon-size: 14px; color: var(--dc-accent); }
  .dc-session-actions {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
    gap: 8px;
  }
  .dc-session-idle {
    margin-top: 12px;
  }

  /* ============ Buttons (cohérents) ============ */
  .dc-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    padding: 10px 14px;
    background: var(--dc-surface);
    color: var(--dc-fg);
    border: 1px solid var(--dc-border);
    border-radius: var(--dc-radius-sm);
    font-family: inherit; font-size: 13px; font-weight: 600;
    cursor: pointer;
    transition: background 0.15s, border-color 0.15s;
  }
  .dc-btn:hover { border-color: var(--dc-muted); }
  .dc-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .dc-btn ha-icon { --mdc-icon-size: 16px; }
  .dc-btn-primary {
    background: var(--dc-accent);
    color: var(--dc-on-accent, var(--dc-fg));
    border-color: transparent;
  }
  .dc-btn-primary:hover { filter: brightness(1.08); }
  .dc-btn-danger {
    color: #c0392b;
    border-color: color-mix(in srgb, #c0392b, transparent 75%);
  }
  .dc-btn-wide { width: 100%; padding: 12px; }

  /* (Les styles modal sont injectés via MODAL_STYLES dans document.head) */

  /* ============ Session compact summary (sous la narrative) ============ */
  .dc-session-strip {
    margin-top: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--dc-hairline);
  }
  .dc-session-headline {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    font-size: 12.5px;
    line-height: 1.25;
    color: var(--dc-muted);
    font-weight: 650;
  }
  .dc-session-parent {
    color: var(--dc-accent);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dc-session-dot {
    color: var(--dc-dim);
  }
  .dc-session-metrics {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 6px;
    margin-top: 8px;
  }
  .dc-session-metric-pill {
    min-width: 0;
    padding: 7px 8px;
    border-radius: 14px;
    background: color-mix(in srgb, var(--dc-muted), transparent 94%);
    border: 1px solid var(--dc-hairline);
  }
  .dc-session-metric-pill .lbl {
    display: block;
    font-size: 9.5px;
    line-height: 1.05;
    color: var(--dc-dim);
    text-transform: uppercase;
    letter-spacing: .045em;
    font-weight: 750;
  }
  .dc-session-metric-pill .val {
    display: block;
    margin-top: 3px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--dc-fg);
    font-size: 11.5px;
    line-height: 1.1;
    font-weight: 750;
    font-variant-numeric: tabular-nums;
  }
  .dc-session-metric-pill.accent .val {
    color: var(--dc-accent);
  }
  .dc-session-inline-controls {
    display: grid;
    gap: 10px;
    margin-top: 10px;
    margin-bottom: 10px;
  }

  .dc-session-headline,
  .dc-session-metrics {
    display: none !important;
  }
  .dc-session-inline-controls {
    padding-top: 0;
  }
  .dc-session-field {
    display: flex;
    flex-direction: column;
    gap: 7px;
    margin-bottom: 12px;
  }
  .dc-session-field:last-child { margin-bottom: 0; }
  .dc-session-inline-controls.no-hp > .dc-session-field:nth-last-child(3) { margin-bottom: 0; }
  .dc-session-field-label {
    align-self: stretch;
    color: var(--dc-dim);
    font-size: 11px;
    font-weight: 850;
    text-transform: uppercase;
    letter-spacing: .06em;
    text-align: left;
  }
  .dc-session-stepper {
    display: grid;
    grid-template-columns: 56px minmax(0, 1fr) 56px;
    gap: 8px;
    align-items: center;
    padding: 8px;
    border-radius: 18px;
    background: color-mix(in srgb, var(--dc-muted), transparent 96%);
    border: 1px solid var(--dc-hairline);
  }
  .dc-round-btn {
    min-height: 40px;
    border: 0;
    border-radius: 14px;
    background: var(--dc-surface);
    color: var(--dc-fg);
    font: inherit;
    font-weight: 850;
    cursor: pointer;
    box-shadow: inset 0 0 0 1px var(--dc-hairline);
  }
  .dc-stepper-value {
    display: flex;
    flex-direction: column;
    align-items: center;
    min-width: 0;
  }
  .dc-stepper-value span {
    color: var(--dc-fg);
    font-size: 24px;
    line-height: 1;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
  }
  .dc-stepper-value small {
    margin-top: 3px;
    color: var(--dc-dim);
    font-size: 10px;
    font-weight: 750;
    text-transform: uppercase;
    letter-spacing: .06em;
  }
  .dc-session-chip-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .dc-chip-btn {
    border: 1px solid var(--dc-hairline);
    border-radius: 999px;
    padding: 7px 10px;
    background: var(--dc-surface);
    color: var(--dc-muted);
    font: inherit;
    font-size: 12px;
    font-weight: 750;
    cursor: pointer;
  }
  .dc-chip-btn.active {
    background: color-mix(in srgb, var(--dc-accent), transparent 80%);
    border-color: color-mix(in srgb, var(--dc-accent), transparent 45%);
    color: var(--dc-fg);
  }
  .dc-session-stop {
    width: 100%;
    display: inline-flex;
    justify-content: center;
    align-items: center;
    gap: 6px;
    padding: 10px 12px;
    border-radius: 16px;
    border: 1px solid color-mix(in srgb, #c0392b, transparent 72%);
    background: color-mix(in srgb, #c0392b, transparent 94%);
    color: #c0392b;
    font: inherit;
    font-size: 13px;
    font-weight: 800;
    cursor: pointer;
  }
  .dc-session-stop ha-icon { --mdc-icon-size: 16px; }
  .dc-session-sensors {
    display: none !important;
  }
  .dc-session-sensor {
    min-width: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      "name temp"
      "delta dist";
    gap: 3px 6px;
    align-items: center;
    padding: 8px 9px;
    border-radius: 16px;
    background: color-mix(in srgb, var(--dc-muted), transparent 96%);
    border: 1px solid var(--dc-hairline);
    color: var(--dc-muted);
  }
  .dc-session-sensor .name {
    grid-area: name;
    min-width: 0;
    color: var(--dc-fg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    line-height: 1.1;
    font-weight: 650;
  }
  .dc-session-sensor .temp {
    grid-area: temp;
    color: var(--dc-fg);
    font-size: 13px;
    line-height: 1;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
  }
  .dc-session-sensor .delta {
    grid-area: delta;
    justify-self: start;
    font-size: 11px;
    line-height: 1;
    color: var(--dc-dim);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .dc-session-sensor.good .delta { color: var(--dc-accent); }
  .dc-session-sensor.bad .delta { color: var(--dc-warm); }
  .dc-session-sensor .dist {
    grid-area: dist;
    justify-self: end;
    font-size: 10px;
    line-height: 1;
    color: var(--dc-dim);
    white-space: nowrap;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .dc-session-sensor.above .dist { color: var(--dc-warm); }
  .dc-session-sensor.below .dist { color: var(--dc-accent); }
  .dc-session-sep {
    color: var(--dc-dim);
    margin: 0 2px;
  }
  .dc-session-banners:empty { display: none; }
  .dc-session-banners {
    display: flex; flex-direction: column; gap: 4px;
    margin-top: 6px;
  }
  .dc-session-banner {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 5px 10px;
    background: color-mix(in srgb, var(--dc-accent), transparent 88%);
    border-radius: var(--dc-radius-sm);
    font-size: 12px; color: var(--dc-fg);
  }
  .dc-session-banner ha-icon { --mdc-icon-size: 14px; color: var(--dc-accent); }

  /* ============ Actions block — boutons full-width stacked ============ */
  .dc-actions-block {
    display: flex; flex-direction: column; gap: 14px;
    padding: 4px 0;
  }
  .dc-actions-primary {
    display: flex; flex-direction: column; gap: 8px;
  }
  .dc-actions-secondary {
    display: flex; flex-direction: column; gap: 6px;
    padding-top: 12px;
    border-top: 1px solid var(--dc-border);
  }
  .dc-action-info {
    display: flex; align-items: flex-start; gap: 8px;
    padding: 12px 14px;
    background: var(--dc-surface);
    border-radius: var(--dc-radius-sm);
    font-size: 13px; color: var(--dc-muted);
    line-height: 1.4;
    margin-bottom: 2px;
  }
  .dc-action-info ha-icon {
    --mdc-icon-size: 18px;
    color: var(--dc-accent);
    flex-shrink: 0;
    margin-top: 1px;
  }
  .dc-action-btn {
    width: 100%;
    display: flex; align-items: center; justify-content: center; gap: 10px;
    padding: 14px 16px;
    background: var(--dc-surface);
    color: var(--dc-fg);
    border: 1px solid var(--dc-border);
    border-radius: var(--dc-radius-sm);
    font-family: inherit; font-size: 14px; font-weight: 600;
    cursor: pointer;
    transition: background 0.15s, border-color 0.15s, filter 0.15s, color 0.15s;
  }
  .dc-action-btn ha-icon { --mdc-icon-size: 20px; flex-shrink: 0; }
  .dc-action-btn:hover { border-color: var(--dc-muted); }
  .dc-action-btn.primary {
    background: var(--dc-accent);
    color: var(--dc-on-accent, white);
    border-color: transparent;
    padding: 16px;
    font-size: 15px;
  }
  .dc-action-btn.primary:hover { filter: brightness(1.08); }
  .dc-action-btn.secondary {
    background: var(--dc-surface);
    border-color: var(--dc-border);
  }
  .dc-action-btn.danger {
    background: color-mix(in srgb, #c0392b, transparent 94%);
    color: #c0392b;
    border-color: color-mix(in srgb, #c0392b, transparent 72%);
    font-weight: 800;
  }
  .dc-action-btn.danger:hover { filter: brightness(1.02); border-color: color-mix(in srgb, #c0392b, transparent 45%); }
  .dc-action-btn.secondary-line {
    background: transparent;
    color: var(--dc-muted);
    border: 1px solid var(--dc-border);
    padding: 11px 14px;
    font-size: 13px;
    font-weight: 500;
  }
  .dc-action-btn.secondary-line:hover {
    color: var(--dc-fg);
    background: var(--dc-surface);
  }

  /* ============ Bloc Actions §3 — contextual ============ */
  .dc-actions-block {
    display: flex; flex-direction: column; gap: 8px;
    padding: 6px 0 4px;
  }
  .dc-action-info {
    display: flex; align-items: flex-start; gap: 8px;
    padding: 10px 12px;
    background: var(--dc-surface);
    border-radius: var(--dc-radius-sm);
    font-size: 13px; color: var(--dc-muted);
    line-height: 1.4;
  }
  .dc-action-info ha-icon {
    --mdc-icon-size: 18px;
    color: var(--dc-accent);
    flex-shrink: 0;
    margin-top: 1px;
  }
  .dc-action-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 8px;
    padding: 12px 16px;
    background: var(--dc-surface);
    color: var(--dc-fg);
    border: 1px solid var(--dc-border);
    border-radius: var(--dc-radius-sm);
    font-family: inherit; font-size: 14px; font-weight: 600;
    cursor: pointer;
    transition: background 0.15s, border-color 0.15s, filter 0.15s;
  }
  .dc-action-btn ha-icon { --mdc-icon-size: 18px; }
  .dc-action-btn:hover { border-color: var(--dc-muted); }
  .dc-action-btn.primary {
    background: var(--dc-accent);
    color: var(--dc-on-accent, white);
    border-color: transparent;
    padding: 14px 18px; font-size: 15px;
  }
  .dc-action-btn.primary:hover { filter: brightness(1.08); }
  .dc-action-btn.secondary {
    background: var(--dc-surface);
    border-color: var(--dc-border);
  }
  .dc-action-btn.ghost {
    background: transparent;
    color: var(--dc-muted);
    border-color: var(--dc-border);
    font-weight: 500;
  }
  .dc-action-btn.ghost:hover { color: var(--dc-fg); }

  /* Contrôle direct collapsé */
  .dc-manual-collapse summary {
    list-style: none;
    cursor: pointer;
    display: flex; align-items: center; gap: 8px;
    padding: 10px 12px;
    background: var(--dc-surface);
    border-radius: var(--dc-radius-sm);
    font-size: 13px; font-weight: 600;
    color: var(--dc-muted);
    user-select: none;
  }
  .dc-manual-collapse summary::-webkit-details-marker { display: none; }
  .dc-manual-collapse summary ha-icon { --mdc-icon-size: 16px; }
  .dc-manual-collapse summary::after {
    content: "▾"; margin-left: auto; opacity: 0.6;
  }
  .dc-manual-collapse[open] summary::after { content: "▴"; }
  .dc-manual-collapse[open] summary {
    border-bottom-left-radius: 0; border-bottom-right-radius: 0;
    margin-bottom: 0;
  }
  .dc-manual-collapse[open] .dc-subblock {
    border-top-left-radius: 0; border-top-right-radius: 0;
    margin-top: 0;
  }

  .dc-sources { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  .dc-source { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px 6px 9px; border-radius: 999px;
    background: var(--dc-surface, rgba(36,40,50,.05)); color: var(--dc-muted); font-size: 13px; line-height: 1; }
  .dc-source ha-icon { --mdc-icon-size: 17px; }
  .dc-source b { color: var(--dc-fg); font-weight: 600; }
  .dc-source.on { background: var(--dc-accent-soft); color: var(--dc-accent); }
  .dc-source.on b { color: var(--dc-accent); }
  .dc-narrative {
    font-size: 14px; line-height: 1.5;
    color: var(--dc-muted);
    margin-bottom: 12px;
    font-weight: 500;
  }
  .dc-narrative .target,
  .dc-narrative .accent {
    color: var(--dc-fg);
    font-weight: 600;
  }
  .dc-narrative .until {
    color: var(--dc-fg);
    font-weight: 600;
  }
  .dc-narrative.warm .target,
  .dc-narrative.warm .accent { color: var(--dc-fg); }
  .dc-narrative.warn { color: var(--dc-warm); }

  /* Thermal rail kept hidden; live curve is intégrée sans boîte. */
  .dc-rail-wrap { display: none !important; }
  .dc-timeline {
    display: none !important;
  }
  .dc-timeline span[data-bind="timeline-text"] {
    display: none;
  }
  .dc-timeline span[data-bind="spark"] {
    display: block;
    height: 48px;
    color: var(--dc-accent);
  }

  /* Pills — minimal, single-line, just the essentials */
  .dc-pills {
    display: flex; flex-wrap: wrap; gap: 6px;
    justify-content: center;
    margin-bottom: 6px;
  }
  .dc-pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 5px 11px;
    border-radius: var(--dc-radius-pill);
    font-size: 11px; font-weight: 600;
    background: var(--dc-surface);
    color: var(--dc-muted);
  }
  .dc-pill ha-icon { --mdc-icon-size: 13px; opacity: 0.7; }
  .dc-pill--ok    { color: var(--dc-accent); background: var(--dc-accent-soft); }
  .dc-pill--warn  { color: var(--dc-warm); background: var(--dc-warm-soft); }
  .dc-pill--info  { color: var(--dc-accent); background: var(--dc-accent-soft); }
  .dc-pill--neutral { color: var(--dc-muted); background: var(--dc-surface); }

  /* Metrics list (in Détails techniques) */
  .dc-metrics { background: transparent; padding: 0; }
  .dc-metric-row {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 0;
    border-bottom: 1px solid var(--dc-hairline);
  }
  .dc-metric-row:last-child { border-bottom: none; }
  .dc-metric-row .label {
    display: flex; align-items: center; gap: 8px;
    font-size: 13px; color: var(--dc-muted); font-weight: 500;
  }
  .dc-metric-row .label ha-icon { --mdc-icon-size: 15px; color: var(--dc-dim); }
  .dc-metric-row .value {
    font-size: 13px; font-weight: 600;
    color: var(--dc-fg);
    font-variant-numeric: tabular-nums;
  }
  .dc-override-row {
    margin-top: 12px; padding: 12px 14px;
    background: rgba(229,115,115,0.10);
    border-radius: var(--dc-radius-sm);
    display: flex; justify-content: space-between; align-items: center;
    font-size: 13px;
  }
  .dc-override-row .lbl {
    color: var(--dc-danger); font-weight: 600;
    display: flex; align-items: center; gap: 8px;
    text-transform: none; letter-spacing: 0;
    font-size: 13px;
  }
  .dc-override-row .val {
    font-weight: 600; color: var(--dc-danger);
    font-variant-numeric: tabular-nums;
  }

  /* Collapsible sections (Détails techniques + Sessions + Manuel) */
  .dc-collapsible,
  .dc-panel {
    margin-top: 10px;
    border-radius: var(--dc-radius-sm);
    background: var(--dc-surface);
    overflow: hidden;
  }
  .dc-collapsible > summary {
    cursor: pointer; list-style: none;
    padding: 12px 14px;
    font-size: 13px; font-weight: 600;
    color: var(--dc-muted);
    display: flex; align-items: center; justify-content: space-between;
    user-select: none;
  }
  .dc-collapsible > summary::-webkit-details-marker { display: none; }
  .dc-collapsible > summary::after {
    content: "›";
    transition: transform 0.2s ease;
    color: var(--dc-dim);
    font-size: 18px; line-height: 1;
  }
  .dc-collapsible[open] > summary { color: var(--dc-fg); }
  .dc-collapsible[open] > summary::after { transform: rotate(90deg); }
  .dc-collapsible > .body, .dc-panel > .body { padding: 14px; }
  /* Détails techniques — opened directly from the temperature readout. */
  .dc-temp-details-toggle { margin: 0; }
  .dc-temp-details-toggle > summary {
    cursor: pointer; list-style: none;
    position: relative;
  }
  .dc-temp-details-toggle > summary::-webkit-details-marker { display: none; }
  .dc-temp-details-toggle > summary::after {
    content: "Détails";
    position: absolute; left: 50%; bottom: -10px; transform: translateX(-50%);
    font-size: 10px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase;
    color: var(--dc-dim); opacity: .72;
  }
  .dc-temp-details-toggle:not(.no-details) > summary:hover::after,
  .dc-temp-details-toggle[open] > summary::after { color: var(--dc-accent); opacity: 1; }
  .dc-temp-details-toggle.no-details > summary { cursor: default; }
  .dc-temp-details-toggle.no-details > summary::after { content: ""; }
  .dc-temp-details-toggle[open] .dc-metrics {
    margin: 18px 0 8px;
    padding: 2px 0 0;
    border-top: 1px solid var(--dc-hairline);
    text-align: left;
  }

  /* ============ §2 PROFILS — compact & clean ============ */
  .dc-season-switch {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 5px;
    padding: 4px;
    margin: 0 0 6px;
    border-radius: 12px;
    background: var(--dc-soft);
  }
  .dc-season-switch button {
    border: 0;
    border-radius: 9px;
    padding: 8px 10px;
    color: var(--dc-muted);
    background: transparent;
    font: inherit;
    font-size: 12px;
    font-weight: 650;
    cursor: pointer;
  }
  .dc-season-switch button.active {
    color: var(--dc-text);
    background: var(--card-background-color, #fff);
    box-shadow: 0 1px 4px rgba(0,0,0,.10);
  }

  /* Profile edit form */
  /* Advanced section (schedule entity picker) — collapsed by default,
     reachable for users who already had a schedule.* setup before time
     windows existed. */


  /* ============ §3 PILOTAGE ============ */
  .dc-control { margin-bottom: 14px; }
  .dc-control:last-child { margin-bottom: 0; }
  .dc-control-label {
    font-size: 12px;
    letter-spacing: 0;
    text-transform: uppercase;
    color: var(--dc-muted); font-weight: 600;
    margin-bottom: 10px;
  }
  .dc-segmented {
    display: flex; gap: 4px;
    background: var(--dc-surface);
    border-radius: 10px;
    padding: 4px;
    border: 1px solid var(--dc-hairline);
  }
  .dc-segmented button {
    flex: 1; padding: 9px 14px;
    border: none; background: transparent;
    color: var(--dc-muted);
    font-size: 13px; font-weight: 600;
    cursor: pointer;
    border-radius: 7px;
    transition: all 0.2s;
  }
  .dc-segmented button:hover { color: var(--dc-fg); }
  .dc-segmented button.active {
    background: var(--dc-bg-bubble-strong);
    color: var(--dc-fg);
  }
  .dc-segmented.tone-warn button.active[data-mode="boost"] {
    background: var(--dc-warm-soft); color: var(--dc-warm);
  }
  .dc-segmented.tone-danger button.active[data-mode="off"] {
    background: rgba(229,115,115,0.13); color: var(--dc-danger);
  }
  .dc-segmented button.active[data-mode="auto"] {
    background: var(--dc-accent-soft); color: var(--dc-accent);
  }

  .dc-quick-actions {
    display: grid; grid-template-columns: 1fr 1fr; gap: 8px;
  }
  .dc-quick-actions button {
    padding: 11px 14px;
    border-radius: 10px;
    border: none;
    background: var(--dc-surface);
    color: var(--dc-fg); cursor: pointer;
    font-weight: 600; font-size: 13px;
    display: flex; align-items: center; justify-content: center; gap: 8px;
    transition: all 0.2s;
  }
  .dc-quick-actions button ha-icon { --mdc-icon-size: 16px; }
  .dc-quick-actions button:hover:not(:disabled) {
    background: var(--dc-bg-bubble-strong);
  }
  .dc-quick-actions button:disabled { opacity: 0.35; cursor: not-allowed; }
  .dc-quick-actions button[data-bind="boost-btn"] {
    color: var(--dc-warm);
    background: var(--dc-warm-soft);
  }
  .dc-quick-actions button[data-bind="boost-btn"]:hover:not(:disabled) {
    background: rgba(255,138,101,0.20);
  }
  .dc-quick-actions button[data-bind="boost-btn"] ha-icon { color: var(--dc-warm); }

  /* Force-start (idle only) */
  .dc-force-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .dc-force-actions button {
    padding: 12px 14px;
    border-radius: 10px;
    border: none;
    cursor: pointer;
    font-weight: 600; font-size: 13px;
    display: flex; align-items: center; justify-content: center; gap: 8px;
    transition: all 0.2s;
  }
  .dc-force-actions button ha-icon { --mdc-icon-size: 16px; }
  .dc-force-actions .force-cool {
    color: var(--dc-cool); background: var(--dc-cool-soft);
  }
  .dc-force-actions .force-cool:hover { background: rgba(0,188,212,0.20); }
  .dc-force-actions .force-cool ha-icon { color: var(--dc-cool); }
  .dc-force-actions .force-heat {
    color: var(--dc-warm); background: var(--dc-warm-soft);
  }
  .dc-force-actions .force-heat:hover { background: rgba(255,138,101,0.20); }
  .dc-force-actions .force-heat ha-icon { color: var(--dc-warm); }

  /* ============ §4 COMMANDE MANUELLE ============ */
  .dc-subblock {
    background: var(--dc-surface);
    border-radius: var(--dc-radius-sm);
    padding: 14px;
    margin-bottom: 10px;
  }
  .dc-subblock:last-child { margin-bottom: 0; }
  .dc-subblock-title {
    font-size: 12px;
    color: var(--dc-muted); font-weight: 600;
    margin-bottom: 12px;
    display: flex; align-items: center; gap: 8px;
  }
  .dc-subblock-title ha-icon { --mdc-icon-size: 16px; color: var(--dc-dim); }

  /* HVAC mode chips */
  .dc-hvac { display: grid; grid-template-columns: repeat(6, 1fr); gap: 5px; }
  .dc-hvac button {
    padding: 9px 4px;
    background: var(--dc-bg-inset);
    border: none;
    border-radius: 10px;
    color: var(--dc-muted); cursor: pointer;
    transition: all 0.2s;
    display: flex; flex-direction: column; align-items: center; gap: 4px;
  }
  .dc-hvac button > div { display: flex; flex-direction: column; align-items: center; gap: 4px; width: 100%; }
  .dc-hvac button .ha-icon-wrap {
    width: 26px; height: 26px;
    display: flex; align-items: center; justify-content: center;
    color: var(--dc-muted);
    transition: all 0.2s;
  }
  .dc-hvac button ha-icon { --mdc-icon-size: 18px; }
  .dc-hvac button span { font-size: 11px; font-weight: 500; }
  .dc-hvac button:hover {
    background: var(--dc-bg-bubble-strong);
    color: var(--dc-fg);
  }
  .dc-hvac button:hover .ha-icon-wrap { color: var(--dc-fg); }
  .dc-hvac button.active { background: var(--dc-bg-bubble-strong); }
  .dc-hvac button.active .ha-icon-wrap { color: var(--hvac-color, var(--dc-fg)); }
  .dc-hvac button.active span { color: var(--dc-fg); }

  /* Setpoint stepper */
  .dc-setpoint {
    display: flex; align-items: center; justify-content: center; gap: 22px;
    margin-top: 14px;
  }
  .dc-setpoint .sp-val {
    font-size: 32px; font-weight: 600;
    min-width: 110px; text-align: center;
    letter-spacing: -0.025em;
    color: var(--dc-fg);
    line-height: 1;
    font-variant-numeric: tabular-nums;
  }
  .dc-setpoint .sp-unit { font-size: 14px; color: var(--dc-muted); font-weight: 500; margin-left: 3px; }
  .dc-setpoint button {
    width: 40px; height: 40px; border-radius: 50%;
    background: var(--dc-bg-inset);
    border: none;
    color: var(--dc-fg);
    font-size: 18px; font-weight: 600;
    cursor: pointer; display: flex; align-items: center; justify-content: center;
    transition: all 0.2s;
  }
  .dc-setpoint button:hover {
    background: var(--dc-accent-soft);
    color: var(--dc-accent);
  }

  /* Fan + swing selects */
  .dc-fanswing { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 14px; }
  .dc-fanswing .field { display: flex; flex-direction: column; gap: 6px; }
  .dc-fanswing label { font-size: 12px; color: var(--dc-muted); font-weight: 500; }
  .dc-fanswing select {
    background: var(--dc-bg-inset);
    border: none;
    border-radius: 10px;
    color: var(--dc-fg);
    padding: 10px 12px;
    font-size: 13px; font-weight: 500;
    appearance: none; -webkit-appearance: none;
    background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'><path fill='rgba(138,146,160,0.8)' d='M0 0l5 6 5-6z'/></svg>");
    background-repeat: no-repeat; background-position: right 12px center;
    padding-right: 32px;
    cursor: pointer;
  }
  .dc-fanswing select:focus { outline: 2px solid var(--dc-accent); outline-offset: -2px; }

  /* Threshold pairs (start/stop side by side) */
  /* Pair grid: side-by-side on wide, stacked on narrow viewports — the
     right-hand field used to fall off the popup width on mobile, making
     the input untappable. auto-fit + minmax handles both cases without a
     media query. */
  .dc-pair {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px;
  }
  .dc-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
  .dc-field label {
    font-size: 0.8em; color: var(--dc-muted); font-weight: 600;
  }
  .dc-input-wrap {
    display: flex; align-items: center; gap: 6px;
    background: var(--dc-bg-inset);
    border-radius: var(--dc-radius-sm); padding: 0 14px;
    transition: outline 0.2s;
    min-width: 0;
  }
  .dc-input-wrap:focus-within { outline: 2px solid var(--dc-accent); outline-offset: -2px; }
  .dc-input-wrap input {
    flex: 1; min-width: 0; padding: 11px 0; background: transparent; border: none;
    color: var(--dc-fg); font-size: 1em; font-weight: 700;
    font-variant-numeric: tabular-nums; text-align: right;
  }
  .dc-input-wrap input:focus { outline: none; }
  .dc-input-wrap .unit { font-size: 0.82em; color: var(--dc-muted); font-weight: 600; }

  /* Temporisations — stack rows instead of cramping 3 cols on narrow widths */
  .dc-rows { display: flex; flex-direction: column; gap: 8px; }
  .dc-rows .dc-field-row {
    display: grid; grid-template-columns: 1fr 110px;
    gap: 12px; align-items: center;
  }
  .dc-rows .dc-field-row label {
    font-size: 0.88em; color: var(--dc-muted); font-weight: 600;
  }

  .dc-err {
    margin: 10px var(--dc-pad); padding: 12px 14px;
    border-radius: var(--dc-radius-sm);
    background: rgba(232,94,84,0.15);
    color: var(--dc-danger); font-size: 0.9em; font-weight: 600;
  }
  .dc-err:empty { display: none; }

  /* ============ SPLIT WIDGETS ============ */
  :host { display: block; }
  ha-card.dc-split-widget {
    --dc-pad: 18px;
    height: auto !important;
    min-height: 0 !important;
  }
  ha-card.dc-split-widget .dc-header { padding: 16px var(--dc-pad) 8px; }
  ha-card.dc-split-widget .dc-header .title { font-size: 17px; font-weight: 760; letter-spacing: -0.02em; }
  ha-card.dc-split-widget .dc-header .subtitle { display: none; }
  ha-card.dc-split-widget .dc-section { padding-bottom: 18px; }
  ha-card.dc-split-widget .dc-section-head { margin-top: 2px; }
  ha-card.dc-widget-pilotage .dc-section-head { display: none; }
  ha-card.dc-widget-pilotage .section-status { padding-top: 2px; }
  ha-card.dc-widget-pilotage .section-auto {
    margin: 4px var(--dc-pad) 0;
    padding: 16px 0 18px;
    border-top: 1px solid var(--dc-hairline);
  }
  ha-card.dc-split-widget .dc-err:empty { display: none; }
  ha-card.dc-split-widget .dc-collapsible { margin-top: 0; }
  ha-card.dc-widget-status .section-auto,
  ha-card.dc-widget-status .section-manual,
  ha-card.dc-widget-status .section-cycles { display: none; }
  /* Pilotage is now the daily widget: current state + automation controls together. */
  ha-card.dc-widget-pilotage .section-manual,
  ha-card.dc-widget-pilotage .section-cycles { display: none; }
  ha-card.dc-widget-manual .section-status,
  ha-card.dc-widget-manual .section-auto,
  ha-card.dc-widget-manual .section-cycles { display: none; }
  ha-card.dc-widget-sessions .section-status,
  ha-card.dc-widget-sessions .section-auto,
  ha-card.dc-widget-sessions .section-manual { display: none; }
`;

const TEMPLATE = `
  <div class="dc-header">
    <div class="head-icon" data-bind="head-icon">
      <ha-icon icon="mdi:home-thermometer-outline" data-bind="head-icon-ico"></ha-icon>
    </div>
    <div class="title-block">
      <div class="title" data-bind="title-text"></div>
      <div class="subtitle" data-bind="subtitle"></div>
    </div>
    <span class="dc-state" data-bind="state-badge">
      <ha-icon icon="mdi:circle-outline" data-bind="state-icon"></ha-icon>
      <span data-bind="state-label">—</span>
    </span>
  </div>

  <!-- ════════════════════════════════════ §1 ÉTAT ACTUEL -->
  <section class="dc-section section-status">
    <div class="dc-section-head">
      <div class="head-bubble"><ha-icon icon="mdi:radar"></ha-icon></div>
      <span class="lbl">État actuel</span>
    </div>

    <div class="dc-hero" data-bind="hero">
      <div class="dc-hero-row">
        <div class="room"><span data-bind="room-temp">—</span><span class="unit">°C</span></div>
        <span class="arrow" data-bind="target-arrow">→</span>
        <div class="target-block" data-bind="target-block">
          <span class="target"><span data-bind="target-temp">—</span><span class="target-unit">°C</span></span>
        </div>
      </div>
      <!-- Bindings legacy hidden : kept pour ne pas casser le code _update -->
      <span data-bind="details-toggle" style="display:none"></span>
      <span data-bind="metric-setpoint-sent" style="display:none"></span>
      <span data-bind="metric-clim-setpoint" style="display:none"></span>
      <span data-bind="metric-clim-sonde" style="display:none"></span>

      <div class="dc-narrative" data-bind="narrative"></div>
      <div class="dc-sources" data-bind="sources"></div>

      <!-- ===== Session active : résumé compact, hiérarchie claire ===== -->
      <div class="dc-session-strip" data-bind="session-strip" style="display:none">
        <div class="dc-session-headline">
          <span class="dc-session-parent" data-bind="session-parent">—</span>
          <span class="dc-session-dot">·</span>
          <span data-bind="session-power-fan">—</span>
        </div>
        <div class="dc-session-metrics">
          <div class="dc-session-metric-pill">
            <span class="lbl">Début</span>
            <span class="val" data-bind="session-started">—</span>
          </div>
          <div class="dc-session-metric-pill">
            <span class="lbl">Fin</span>
            <span class="val" data-bind="session-max-end">—</span>
          </div>
          <div class="dc-session-metric-pill accent">
            <span class="lbl">Gain</span>
            <span class="val" data-bind="session-gain">—</span>
          </div>
          <div class="dc-session-metric-pill">
            <span class="lbl">Rythme</span>
            <span class="val" data-bind="session-rate">—</span>
          </div>
          <div class="dc-session-metric-pill dc-session-cutoff-wrap" data-bind="session-cutoff-row" style="display:none">
            <span class="lbl">Coupure</span>
            <span class="val" data-bind="session-cutoff">—</span>
          </div>
        </div>
        <div class="dc-session-inline-controls">
          <div class="dc-session-field" data-bind="session-target-control">
            <div class="dc-session-field-label">Cible</div>
            <div class="dc-session-stepper">
              <button class="dc-round-btn" data-session-action="target-dec" aria-label="Baisser la cible">−</button>
              <div class="dc-stepper-value">
                <span data-bind="session-target-value">—</span>
              </div>
              <button class="dc-round-btn" data-session-action="target-inc" aria-label="Monter la cible">+</button>
            </div>
          </div>
          <div class="dc-session-field">
            <div class="dc-session-field-label">Fin</div>
            <div class="dc-session-stepper">
              <button class="dc-round-btn" data-session-action="end-dec" aria-label="Retirer une heure">−1h</button>
              <div class="dc-stepper-value">
                <span data-bind="session-end-value">—</span>
              </div>
              <button class="dc-round-btn" data-session-action="end-inc" aria-label="Ajouter une heure">+1h</button>
            </div>
          </div>
          <div class="dc-session-field" data-hp-only>
            <div class="dc-session-field-label">Puissance</div>
            <div class="dc-session-chip-row">
              <button class="dc-chip-btn" data-session-power="doux">Doux</button>
              <button class="dc-chip-btn" data-session-power="normal">Normal</button>
              <button class="dc-chip-btn" data-session-power="agressif">Fort</button>
            </div>
          </div>
          <div class="dc-session-field" data-hp-only>
            <div class="dc-session-field-label">Ventilation</div>
            <div class="dc-session-chip-row">
              <button class="dc-chip-btn" data-session-fan="doux">Quiet</button>
              <button class="dc-chip-btn" data-session-fan="normal">Auto</button>
              <button class="dc-chip-btn" data-session-fan="fort">4/5</button>
            </div>
          </div>
        </div>
        <span data-bind="session-start-current" style="display:none">—</span>
        <div class="dc-session-banners" data-bind="session-banners"></div>
      </div>

      <div class="dc-pills" data-bind="status-pills"></div>

      <!-- Élements legacy bindings (hidden, gardés pour _updateSessionBlock interne) -->
      <span data-bind="session-target" style="display:none"></span>
      <span data-bind="session-fan" style="display:none"></span>
      <!-- session-block et session-idle-block conservés pour compat update -->
      <div data-bind="session-block" style="display:none"></div>
      <div data-bind="session-idle-block" style="display:none"></div>
    </div>

    <div class="dc-override-row" data-bind="override-row" style="display:none">
      <span class="lbl"><ha-icon icon="mdi:account-clock"></ha-icon>Override jusqu'à</span>
      <span class="val" data-bind="override-until-val">—</span>
    </div>

    <!-- Hidden legacy hero elements kept for JS compat (no-op'd) -->
    <div class="dc-rail-wrap" data-bind="rail-wrap" style="display:none">
      <span data-bind="rail-fill"></span>
      <span data-bind="rail-target"></span>
      <span data-bind="rail-cursor"><span data-bind="rail-cursor-val"></span></span>
      <span data-bind="rail-bound-left"></span><span data-bind="rail-bound-right"></span>
    </div>
    <div class="dc-timeline" data-bind="timeline" style="display:none">
      <span data-bind="timeline-text"></span><span data-bind="spark"></span>
    </div>

  </section>

  <!-- ════════════════════════════════════ §3 ACTIONS CONTEXTUELLES -->
  <section class="dc-section section-auto">
    <div class="dc-section-head">
      <div class="head-bubble"><ha-icon icon="mdi:gesture-tap"></ha-icon></div>
      <span class="lbl">Actions</span>
    </div>
    <div class="dc-actions-block" data-bind="actions-block"></div>
  </section>

  <!-- Élements legacy bindings cachés (compat _wireUp + _update internes) -->
  <div class="section-manual" style="display:none" data-bind="manual-clim-block">
    <div data-bind="hvac-modes"></div>
    <button data-bind="sp-dec"></button>
    <button data-bind="sp-inc"></button>
    <span data-bind="setpoint"></span>
    <select data-bind="fan-select"></select>
    <select data-bind="swing-select"></select>
    <button data-bind="boost-btn"></button>
    <button data-bind="resume-btn"></button>
    <button data-bind="force-cool-btn"></button>
    <button data-bind="force-heat-btn"></button>
    <div data-bind="mode">
      <button data-mode="auto"></button>
      <button data-mode="off"></button>
      <button data-mode="boost"></button>
    </div>
  </div>

  <!-- ════════════════════════════════════ §5 SESSIONS RÉCENTES -->
  <section class="dc-section section-cycles">
    <div class="dc-cycles-empty" data-bind="cycles-empty" style="display:none">
      Aucune session terminée pour l'instant.
    </div>
    <div class="dc-cycles-list" data-bind="cycles-list"></div>
  </section>

  <div class="dc-err" data-bind="error"></div>
`;

class DelormejClimateStatusCard extends DelormejClimateCard {}
DelormejClimateStatusCard.widgetVariant = "status";
class DelormejClimatePilotageCard extends DelormejClimateCard {}
DelormejClimatePilotageCard.widgetVariant = "pilotage";
/**
 * Carte manuelle obsolète (v0.23.2). Désormais le contrôle direct est une
 * action contextuelle (modal) dans la carte principale. On garde la classe
 * pour ne pas casser les dashboards existants : elle se rend en simple
 * message d'avis pour que l'utilisateur la retire de son dashboard.
 */
class DelormejClimateManualCard extends HTMLElement {
  setConfig(_config) {
    this._rendered = false;
  }
  static getStubConfig() { return { type: "custom:climate-manager-manual-card" }; }
  getCardSize() { return 1; }
  getGridOptions() { return { columns: 12, rows: 1, min_rows: 1 }; }
  set hass(_hass) {
    if (this._rendered) return;
    this._rendered = true;
    this.innerHTML = `
      <ha-card style="padding:14px 16px; display:flex; gap:10px; align-items:center; border-radius:14px;">
        <ha-icon icon="mdi:information-outline" style="--mdc-icon-size:20px; color: var(--secondary-text-color);"></ha-icon>
        <div style="font-size:13px; color: var(--secondary-text-color); line-height:1.4;">
          Cette carte est <b>obsolète</b>. Le contrôle direct de la clim est désormais accessible
          via l'action <i>Contrôle direct de la clim</i> dans la carte principale.
          <br><span style="color: var(--primary-text-color);">Retire-la de ton dashboard.</span>
        </div>
      </ha-card>
    `;
  }
}
/** Legacy programme card (≤ 0.24): the programme is set in the « Climat »
 * panel now, so the card renders nothing and leaves the dashboard clean. */
class DelormejClimateProfilesCard extends HTMLElement {
  setConfig(_config) { this.style.display = "none"; }
  static getStubConfig() { return { type: "custom:climate-manager-profiles-card" }; }
  getCardSize() { return 0; }
  getGridOptions() { return { columns: 12, rows: 0, min_rows: 0 }; }
  set hass(_hass) {}
}
/** House operating mode: which equipment heats or cools. Daily use, no settings. */
class ClimateManagerModeCard extends HTMLElement {
  setConfig(config) {
    this._config = config || {};
    this._entity = this._config.entity || "select.climate_manager_operating_mode";
  }
  static getStubConfig() { return { type: "custom:climate-manager-mode-card" }; }
  getCardSize() { return 2; }
  getGridOptions() { return { columns: 12, rows: "auto" }; }

  set hass(hass) {
    this._hass = hass;
    const st = hass.states[this._entity];
    this._switches = Object.values(hass.states).filter((s) => s.entity_id.startsWith("switch.") && s.attributes.equipment_id);
    const key = st ? JSON.stringify([st.state, st.attributes.options, st.attributes.equipments, this._switches.map((s) => [s.entity_id, s.state])]) : "none";
    if (key === this._key) return;
    this._key = key;
    this._render(st);
  }

  _render(st) {
    if (!this._card) {
      this._card = document.createElement("ha-card");
      this.appendChild(this._card);
      this._card.addEventListener("click", (e) => {
        const sw = e.target.closest("button[data-switch]");
        if (sw) {
          const on = sw.getAttribute("aria-checked") === "true";
          this._hass.callService("switch", on ? "turn_off" : "turn_on", { entity_id: sw.dataset.switch });
          return;
        }
        const b = e.target.closest("button[data-option]");
        if (!b || b.classList.contains("on")) return;
        this._hass.callService("select", "select_option", { entity_id: this._entity, option: b.dataset.option });
      });
    }
    if (!st) { this._card.innerHTML = `<div style="padding:16px">Climate Manager indisponible.</div>`; return; }
    const a = st.attributes;
    const off = !a.mode_id;
    const warm = a.direction === "heat";
    const running = (a.equipments || []).filter((e) => e.running);
    const icons = { heat: "mdi:fire", cool: "mdi:snowflake" };
    const options = a.options || [];
    const inMode = (a.equipments || []).filter((e) => e.in_mode);
    const allOut = inMode.length > 0 && inMode.every((e) => e.enabled === false);
    const line = off
      ? "Rien ne démarre seul."
      : allOut
        ? `${inMode.map((e) => e.name).join(" et ")} hors service : rien ne démarre.`
      : running.length
        ? `${running.map((e) => e.name).join(" et ")} ${running.length > 1 ? (warm ? "chauffent" : "refroidissent") : (warm ? "chauffe" : "refroidit")} en ce moment.`
        : "Tout est à température.";
    this._card.className = `cm-mode ${off ? "off" : warm ? "warm" : "cool"}`;
    this._card.innerHTML = `<style>${MODE_STYLES}</style>
      <div class="cm-mode-head">
        <div class="cm-mode-bubble"><ha-icon icon="${off ? "mdi:power" : icons[a.direction] || "mdi:home-thermometer-outline"}"></ha-icon></div>
        <div class="cm-mode-text"><div class="cm-mode-label">Mode</div><div class="cm-mode-name">${st.state}</div></div>
        <div class="cm-mode-line">${line}</div>
      </div>
      <div class="cm-mode-pills">${options.map((o) => `<button data-option="${o}" class="${o === st.state ? "on" : ""}">${o}</button>`).join("")}</div>
      ${this._equipmentRows(a)}`;
  }

  /** One row per equipment: « En service » switch (Climate Manager may start it). */
  _equipmentRows(a) {
    const off = !a.mode_id;  // « Arrêt »: running means its own programme, not us
    const byId = Object.fromEntries((this._switches || []).map((s) => [s.attributes.equipment_id, s]));
    const rows = (a.equipments || []).filter((e) => byId[e.id]).map((e) => {
      const sw = byId[e.id];
      const on = sw.state === "on";
      const icon = e.kind === "heat_pump" ? "mdi:air-conditioner" : "mdi:water-boiler";
      const status = !on ? "Hors service" : e.running ? (off ? "En marche" : a.direction === "cool" ? "Refroidit" : "Chauffe") : e.hot_water ? "Eau chaude" : "En service";
      return `<div class="cm-eq ${on ? "" : "out"} ${on && e.running ? "run" : ""}">
        <ha-icon icon="${icon}"></ha-icon>
        <div class="cm-eq-text"><b>${e.name}</b><span>${status}</span></div>
        <button class="cm-eq-switch" role="switch" aria-checked="${on}" data-switch="${sw.entity_id}" title="${on ? "Mettre hors service" : "Remettre en service"}"><i></i></button>
      </div>`;
    });
    return rows.length ? `<div class="cm-eqs">${rows.join("")}</div>` : "";
  }
}

const MODE_STYLES = `
  ha-card.cm-mode { --cm-accent: var(--state-climate-heat-color, #ff8a65); --cm-soft: color-mix(in srgb, var(--cm-accent), transparent 86%);
    padding: 16px; border-radius: var(--ha-card-border-radius, 24px); display: flex; flex-direction: column; gap: 14px; }
  ha-card.cm-mode.cool { --cm-accent: var(--state-climate-cool-color, #00acc1); }
  ha-card.cm-mode.off { --cm-accent: var(--secondary-text-color); }
  .cm-mode-head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  .cm-mode-bubble { width: 42px; height: 42px; border-radius: 14px; display: grid; place-items: center; background: var(--cm-soft); color: var(--cm-accent); flex: none; }
  .cm-mode-bubble ha-icon { --mdc-icon-size: 22px; }
  .cm-mode-text { display: flex; flex-direction: column; min-width: 0; }
  .cm-mode-label { font-size: 12px; color: var(--secondary-text-color); }
  .cm-mode-name { font-size: 18px; font-weight: 600; color: var(--primary-text-color); }
  .cm-mode-line { margin-left: auto; font-size: 13px; color: var(--secondary-text-color); }
  .cm-mode-pills { display: flex; gap: 4px; padding: 4px; border-radius: 999px; background: var(--secondary-background-color, rgba(36,40,50,.05)); overflow-x: auto; }
  .cm-mode-pills button { flex: 1; border: 0; background: transparent; font: inherit; font-size: 13px; font-weight: 500; color: var(--secondary-text-color);
    padding: 9px 12px; border-radius: 999px; cursor: pointer; white-space: nowrap; }
  .cm-mode-pills button.on { background: var(--card-background-color, #fff); color: var(--primary-text-color); font-weight: 600;
    box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  .cm-eqs { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; }
  .cm-eq { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 16px;
    border: 1px solid var(--divider-color, rgba(0,0,0,.08)); }
  .cm-eq > ha-icon { --mdc-icon-size: 20px; color: var(--secondary-text-color); flex: none; }
  .cm-eq.run > ha-icon { color: var(--cm-accent); }
  .cm-eq-text { display: flex; flex-direction: column; min-width: 0; flex: 1; line-height: 1.25; }
  .cm-eq-text b { font-size: 14px; font-weight: 600; color: var(--primary-text-color); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cm-eq-text span { font-size: 12px; color: var(--secondary-text-color); }
  .cm-eq.run .cm-eq-text span { color: var(--cm-accent); font-weight: 500; }
  .cm-eq.out .cm-eq-text b { color: var(--secondary-text-color); }
  .cm-eq-switch { flex: none; width: 40px; height: 24px; border: 0; padding: 0; border-radius: 999px; cursor: pointer; position: relative;
    background: var(--disabled-color, #bdbdbd); transition: background .15s; }
  .cm-eq-switch i { position: absolute; top: 3px; left: 3px; width: 18px; height: 18px; border-radius: 50%; background: #fff;
    box-shadow: 0 1px 2px rgba(0,0,0,.2); transition: transform .15s; }
  .cm-eq-switch[aria-checked="true"] { background: var(--primary-color); }
  .cm-eq-switch[aria-checked="true"] i { transform: translateX(16px); }
  @media (max-width: 520px) {
    .cm-mode-line { margin-left: 0; width: 100%; }
    .cm-mode-pills { flex-wrap: wrap; border-radius: 20px; }
    .cm-mode-pills button { flex: 1 1 auto; }
  }
`;

class DelormejClimateSessionsCard extends DelormejClimateCard {}
DelormejClimateSessionsCard.widgetVariant = "sessions";

/* ============================================================== daily cards
 * One card per room, one per equipment, one for the house: everything
 * Climate Manager decides, in one place, with the controls of daily use.
 *   type: custom:climate-manager-zone-card       zone: rdc  (title, icon)
 *   type: custom:climate-manager-house-card
 *   type: custom:climate-manager-summary-card     (zones: [{zone, name}], path)
 *   type: custom:climate-manager-equipment-card  equipment: boiler
 *        (facts: [{entity, name, on, off}], hot_water: setpoint entity, hot_water_temp, link: {path, label})
 */
const CM_MODE_ENTITY = "select.climate_manager_operating_mode";
const cmEsc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
const cmDeg = (v, digits = 1) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)))
  ? "—" : `${Number(v).toLocaleString("fr-FR", { minimumFractionDigits: digits, maximumFractionDigits: digits })}°`;
const cmTime = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  const now = new Date();
  const hm = d.getMinutes() ? `${d.getHours()} h ${String(d.getMinutes()).padStart(2, "0")}` : `${d.getHours()} h`;
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  if (d.toDateString() === now.toDateString()) return hm;
  if (d.toDateString() === tomorrow.toDateString()) return `demain ${hm}`;
  return `${d.toLocaleDateString("fr-FR", { weekday: "long" })} ${hm}`;
};
const cmNavigate = (path) => {
  history.pushState(null, "", path);
  window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
};

/** The bus link to the thermostat is down: what it really holds. */
const cmLinkLine = (t) => `<div class="cmd-line"><ha-icon icon="mdi:lan-disconnect" style="color:var(--warning-color, #c77a12)"></ha-icon><span class="k">Liaison perdue</span><span class="v">${t.link_lost_since_ts ? `depuis ${cmTime(new Date(t.link_lost_since_ts * 1000).toISOString())} ` : ""}<span>le thermostat garde sa dernière consigne reçue</span></span></div>`;
const CM_DAILY_STYLES = `
  ha-card.cmd { padding: 16px 18px; border-radius: var(--ha-card-border-radius, 24px);
    --cmd-heat: var(--state-climate-heat-color, #ff8a65); --cmd-cool: var(--state-climate-cool-color, #00acc1);
    --cmd-accent: var(--cmd-heat); --cmd-soft: color-mix(in srgb, var(--cmd-accent), transparent 86%);
    --cmd-muted: var(--secondary-text-color); --cmd-bg: var(--secondary-background-color, rgba(36,40,50,.05));
    --cmd-line: var(--divider-color, rgba(0,0,0,.08)); --cmd-ok: var(--success-color, #2f9e6b); color: var(--primary-text-color); }
  ha-card.cmd.cool { --cmd-accent: var(--cmd-cool); }
  ha-card.cmd.off { --cmd-accent: var(--cmd-muted); }
  .cmd-top { display: flex; align-items: center; gap: 12px; }
  .cmd-ico { width: 40px; height: 40px; border-radius: 13px; display: grid; place-items: center; flex: none;
    background: var(--cmd-soft); color: var(--cmd-accent); }
  .cmd-ico ha-icon { --mdc-icon-size: 22px; }
  .cmd-name { display: flex; flex-direction: column; min-width: 0; flex: 1; line-height: 1.25; }
  .cmd-name b { font-size: 16px; font-weight: 600; }
  .cmd-name span { font-size: 12px; color: var(--cmd-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cmd-badge { font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; background: var(--cmd-bg); color: var(--cmd-muted);
    white-space: nowrap; display: inline-flex; align-items: center; gap: 4px; }
  .cmd-badge ha-icon { --mdc-icon-size: 14px; }
  .cmd-badge.run { background: var(--cmd-soft); color: var(--cmd-accent); }
  .cmd-badge.hand { background: color-mix(in srgb, var(--warning-color, #f4a33c), transparent 84%); color: var(--warning-color, #c77a12); }
  .cmd-temp { font-size: 44px; font-weight: 300; letter-spacing: -.03em; line-height: 1; margin: 16px 0 2px; }
  .cmd-temp small { font-size: 18px; color: var(--cmd-muted); }
  .cmd-lines { margin-top: 12px; border-top: 1px solid var(--cmd-line); }
  .cmd-line { display: flex; align-items: center; gap: 10px; padding: 9px 0; border-bottom: 1px solid var(--cmd-line); font-size: 13px; }
  .cmd-line > ha-icon { --mdc-icon-size: 17px; color: var(--cmd-muted); flex: none; }
  .cmd-line .k { color: var(--cmd-muted); width: 92px; flex: none; }
  .cmd-line .v { font-weight: 600; flex: 1; min-width: 0; }
  .cmd-line .v span { font-weight: 400; color: var(--cmd-muted); }
  .cmd-ctl { display: flex; align-items: center; justify-content: space-between; gap: 14px; margin-top: 14px; flex-wrap: wrap; }
  .cmd-step { display: flex; align-items: center; gap: 10px; }
  .cmd-rnd { width: 36px; height: 36px; border-radius: 50%; border: 1.5px solid color-mix(in srgb, var(--cmd-accent), transparent 55%);
    background: none; color: var(--cmd-accent); display: grid; place-items: center; cursor: pointer; padding: 0; }
  .cmd-rnd ha-icon { --mdc-icon-size: 18px; }
  .cmd-rnd:disabled { opacity: .35; cursor: default; }
  .cmd-setp { font-size: 24px; font-weight: 600; min-width: 66px; text-align: center; font-variant-numeric: tabular-nums; }
  .cmd-setp.dim { color: var(--cmd-muted); }
  .cmd-seg { display: flex; gap: 2px; padding: 3px; border-radius: 12px; background: var(--cmd-bg); flex: 1; max-width: 270px; min-width: 210px; }
  .cmd-seg button { flex: 1; border: 0; background: transparent; font: inherit; font-size: 13px; font-weight: 600; color: var(--cmd-muted);
    padding: 7px 8px; border-radius: 9px; cursor: pointer; }
  .cmd-seg button.on { background: var(--card-background-color, #fff); color: var(--primary-text-color); box-shadow: 0 1px 3px rgba(0,0,0,.1); }
  .cmd-seg button:disabled { opacity: .4; cursor: default; }
  .cmd-seg button small { display: block; font-weight: 500; font-size: 11px; color: var(--cmd-muted); }
  .cmd-banner { margin-top: 12px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    background: var(--cmd-soft); color: var(--primary-text-color); border-radius: 12px; padding: 8px 8px 8px 12px; font-size: 13px; }
  .cmd-banner > span { display: flex; align-items: center; gap: 8px; }
  .cmd-banner ha-icon { --mdc-icon-size: 17px; color: var(--cmd-accent); }
  .cmd-pill { border: 0; background: var(--card-background-color, #fff); border-radius: 999px; padding: 6px 12px; font: inherit;
    font-weight: 600; font-size: 12px; color: var(--primary-text-color); cursor: pointer; }
  .cmd-note { margin-top: 12px; background: var(--cmd-bg); border-radius: 12px; padding: 10px 12px; font-size: 13px; display: flex; gap: 10px; align-items: center; }
  .cmd-note > ha-icon { --mdc-icon-size: 18px; color: var(--cmd-muted); flex: none; }
  .cmd-facts { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-top: 12px; }
  .cmd-fact { background: var(--cmd-bg); border-radius: 12px; padding: 8px 11px; min-width: 0; }
  .cmd-fact b { display: block; font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cmd-fact span { font-size: 11px; color: var(--cmd-muted); }
  .cmd-foot { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-top: 12px; font-size: 13px; }
  .cmd-foot .muted { color: var(--cmd-muted); }
  .cmd-link { border: 0; background: none; font: inherit; font-size: 12px; font-weight: 600; color: var(--cmd-muted); cursor: pointer;
    display: inline-flex; align-items: center; gap: 2px; padding: 4px 0; margin-left: auto; }
  .cmd-link ha-icon { --mdc-icon-size: 16px; }
  .cmd-house { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; }
  .cmd-house .cmd-top { flex: none; }
  .cmd-house .cmd-seg { max-width: none; flex: 1; min-width: 280px; }
  .cmd-house-line { width: 100%; font-size: 13px; color: var(--cmd-muted); }
  .cmd-ctl .cmd-seg { flex: 1 1 220px; max-width: none; }
  @media (max-width: 600px) {
    .cmd-facts { grid-template-columns: repeat(2, 1fr); }
    .cmd-house .cmd-seg button small { display: none; }
    .cmd-house .cmd-seg button { padding: 10px 6px; }
  }
  .cmd-opts { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; margin-top: 14px; }
  .cmd-opt { border: 1.5px solid var(--cmd-line); background: none; border-radius: 14px; padding: 10px 12px; text-align: left; font: inherit;
    color: var(--primary-text-color); cursor: pointer; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .cmd-opt ha-icon { --mdc-icon-size: 20px; color: var(--cmd-muted); margin-bottom: 4px; }
  .cmd-opt b { font-size: 14px; font-weight: 600; }
  .cmd-opt span { font-size: 11.5px; color: var(--cmd-muted); }
  .cmd-opt.on { border-color: var(--cmd-accent); background: var(--cmd-soft); cursor: default; }
  .cmd-opt.on ha-icon { color: var(--cmd-accent); }
  .cmd-truth { align-items: flex-start; line-height: 1.45; }
  .cmd-truth > ha-icon { margin-top: 1px; }
  .cmd-chev { --mdc-icon-size: 22px; color: var(--cmd-muted); flex: none; }
  .cmd-facts-1 { grid-template-columns: 1fr; } .cmd-facts-2 { grid-template-columns: 1fr 1fr; } .cmd-facts-3 { grid-template-columns: repeat(3, 1fr); }
  .cmd-facts-2 .cmd-fact b, .cmd-facts-3 .cmd-fact b { font-size: 20px; font-weight: 600; line-height: 1.2; }
  .cmd-next { margin-top: 12px; display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--cmd-muted); }
  .cmd-next ha-icon { --mdc-icon-size: 17px; flex: none; }
  .cmd-next b { color: var(--primary-text-color); font-weight: 600; }
  ha-card.cmd.summary { cursor: pointer; }
  @media (max-width: 600px) { .cmd-opts { grid-template-columns: 1fr 1fr; } }
  .cmd-err { margin-top: 10px; font-size: 12px; color: var(--error-color, #db4437); }
`;

class ClimateManagerDailyCard extends HTMLElement {
  getCardSize() { return 4; }
  getGridOptions() { return { columns: 12, rows: "auto" }; }
  _mount(cls) {
    if (!this._card) {
      this._card = document.createElement("ha-card");
      this.appendChild(this._card);
      this._card.addEventListener("click", (e) => this._onClick(e));
    }
    this._card.className = `cmd ${cls}`;
  }
  _plant() { return this._hass?.states[CM_MODE_ENTITY]; }
  async _ws(msg) {
    try { this._error = null; await this._hass.callWS(msg); } catch (err) { this._error = err?.message || "Commande refusée"; this._paint(true); }
  }
  set hass(hass) {
    this._hass = hass;
    const key = JSON.stringify(this._watch().map((e) => {
      const s = hass.states[e];
      return s ? [s.state, s.last_updated] : null;
    }));
    if (key === this._key) return;
    this._key = key;
    this._paint();
  }
  _onClick() {}
}

/** A room: temperature, what the programme asks now and next, and the daily controls. */
class ClimateManagerZoneCard extends ClimateManagerDailyCard {
  setConfig(config) {
    if (!config?.zone) throw new Error("Required: `zone` (e.g. 'rdc')");
    this._config = config;
    this._pending = null;
  }
  static getStubConfig() { return { type: "custom:climate-manager-zone-card", zone: "rdc" }; }
  _ent(suffix) { return `sensor.climate_manager_${this._config.zone}_${suffix}`; }
  _watch() { return [this._ent("state"), this._ent("zone_temperature"), CM_MODE_ENTITY]; }

  _view() {
    const st = this._hass.states[this._ent("state")];
    if (!st) return null;
    const a = st.attributes;
    const plant = this._plant()?.attributes || {};
    const dir = plant.direction || null;
    const prog = a.programme || null;
    const sess = a.session || null;
    const control = a.control || "auto";
    const running = st.state === "running";
    const sources = (a.sources || []).filter((s) => s.in_mode);
    const target = sess?.target ?? a.target_temperature ?? (prog && (!dir || prog.mode === dir) ? prog.target : null);
    return { st, a, dir, prog, sess, control, running, sources, target };
  }

  _paint(keep) {
    const v = this._view();
    if (!v) { this._mount("off"); this._card.innerHTML = `<style>${CM_DAILY_STYLES}</style><div>Zone ${cmEsc(this._config.zone)} introuvable.</div>`; return; }
    const { st, a, dir, prog, control, running, sources } = v;
    if (this._pending !== null && !keep && Math.abs(this._pending - (v.target ?? NaN)) < 0.01) this._pending = null;
    const noMode = !a.operating_mode;
    this._mount(noMode ? "off" : dir === "cool" ? "cool" : "heat");
    const room = this._hass.states[this._ent("zone_temperature")]?.state;
    const title = this._config.title || a.friendly_name?.replace(/ (état|state)$/i, "") || this._config.zone;
    const icon = this._config.icon || "mdi:home-thermometer-outline";
    const who = noMode ? "Climate Manager ne pilote rien" : sources.length ? sources.map((s) => s.name).join(" + ") : "Aucun équipement dans ce mode";
    const verb = dir === "cool" ? "Refroidit" : "Chauffe";
    const badge = st.state === "window_open" ? `<span class="cmd-badge hand"><ha-icon icon="mdi:window-open-variant"></ha-icon>Fenêtre ouverte</span>`
      : control === "manual" ? `<span class="cmd-badge hand"><ha-icon icon="mdi:hand-back-right-outline"></ha-icon>À la main</span>`
      : running ? `<span class="cmd-badge run"><ha-icon icon="${dir === "cool" ? "mdi:snowflake" : "mdi:fire"}"></ha-icon>${verb}</span>`
      : `<span class="cmd-badge">${noMode ? "Pas piloté" : "En veille"}</span>`;

    // Now
    const progTxt = prog ? `${cmEsc(prog.name)} · ${cmDeg(prog.target)}` : "Aucun créneau";
    let now;
    if (noMode) now = `Rien ne démarre <span>programme : ${progTxt}</span>`;
    else if (control === "force") now = `À la main · ${cmDeg(v.target)} <span>${prog ? `au lieu de ${progTxt}` : ""}</span>`;
    else if (control === "off") now = `Coupé <span>${prog ? `au lieu de ${progTxt}` : ""}</span>`;
    else if (control === "manual") now = `Réglée sur l'appareil <span>le programme attend</span>`;
    else now = `${progTxt} <span>${running ? (dir === "cool" ? "refroidit" : "chauffe") : prog ? "à température" : "rien à faire"}</span>`;
    // Next
    const nxt = a.next_change;
    const ret = a.on_return;
    const lines = [`<div class="cmd-line"><ha-icon icon="mdi:calendar-clock"></ha-icon><span class="k">Maintenant</span><span class="v">${now}</span></div>`];
    if (nxt) {
      const what = nxt.name ? `${cmEsc(nxt.name)} · ${cmDeg(nxt.target)}` : "fin du programme";
      const back = control !== "auto" ? "<span>retour au programme</span>" : "";
      lines.push(`<div class="cmd-line"><ha-icon icon="mdi:clock-outline"></ha-icon><span class="k">${cmTime(nxt.at)}</span><span class="v">${what} ${back}</span></div>`);
    }
    if (ret) lines.push(`<div class="cmd-line"><ha-icon icon="mdi:home-import-outline"></ha-icon><span class="k">À ton retour</span><span class="v">${cmEsc(ret.name)} · ${cmDeg(ret.target)}</span></div>`);

    // Controls
    const shown = this._pending ?? v.target;
    const canForce = !noMode && sources.some((s) => s.enabled !== false);
    const canCut = !noMode && (control === "force" || control === "manual" || running || (!!prog && control !== "off"));
    const seg = (id, label, on, enabled) => `<button data-ctl="${id}" class="${on ? "on" : ""}" ${enabled ? "" : "disabled"}>${label}</button>`;
    const ctl = `<div class="cmd-ctl">
        <div class="cmd-step">
          <button class="cmd-rnd" data-step="-1" ${canForce ? "" : "disabled"} title="Baisser"><ha-icon icon="mdi:minus"></ha-icon></button>
          <div class="cmd-setp ${control === "off" || (control === "auto" && !running) ? "dim" : ""}">${cmDeg(shown)}</div>
          <button class="cmd-rnd" data-step="1" ${canForce ? "" : "disabled"} title="Monter"><ha-icon icon="mdi:plus"></ha-icon></button>
        </div>
        <div class="cmd-seg">${seg("auto", "Auto", control === "auto", true)}${seg("force", "Forcer", control === "force", canForce)}${seg("off", "Couper", control === "off", canCut || control === "off")}</div>
      </div>`;
    const until = nxt ? ` jusqu'à ${cmTime(nxt.at)}` : "";
    const bannerTxt = control === "force" ? `${cmDeg(v.target)} à la main${until}`
      : control === "off" ? `Coupé${until}`
      : control === "manual" ? `Réglée directement sur l'appareil${a.override_until_at ? ` jusqu'à ${cmTime(a.override_until_at)}` : ""}` : "";
    const banner = bannerTxt ? `<div class="cmd-banner"><span><ha-icon icon="mdi:hand-back-right-outline"></ha-icon>${bannerTxt}</span><button class="cmd-pill" data-ctl="auto">Reprendre le programme</button></div>` : "";

    this._card.innerHTML = `<style>${CM_DAILY_STYLES}</style>
      <div class="cmd-top"><div class="cmd-ico"><ha-icon icon="${cmEsc(icon)}"></ha-icon></div>
        <div class="cmd-name"><b>${cmEsc(title)}</b><span>${cmEsc(who)}</span></div>${badge}</div>
      <div class="cmd-temp">${room && !Number.isNaN(Number(room)) ? Number(room).toLocaleString("fr-FR", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : "—"}<small> °C</small></div>
      <div class="cmd-lines">${lines.join("")}</div>
      ${ctl}${banner}${this._error ? `<div class="cmd-err">${cmEsc(this._error)}</div>` : ""}`;
  }

  _onClick(e) {
    const v = this._view();
    if (!v) return;
    const zoneId = v.a.zone_id;
    const step = e.target.closest("[data-step]");
    if (step && !step.disabled) {
      const base = this._pending ?? v.target ?? (v.dir === "cool" ? 25 : 21);
      this._pending = Math.min(30, Math.max(10, Math.round((Number(base) + 0.5 * Number(step.dataset.step)) * 2) / 2));
      this._paint(true);
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this._ws({ type: "climate_manager/zone/control", zone_id: zoneId, action: "force", target: this._pending }), 1200);
      return;
    }
    const ctl = e.target.closest("[data-ctl]");
    if (!ctl || ctl.disabled || (ctl.classList.contains("on") && ctl.dataset.ctl !== "force")) return;
    clearTimeout(this._timer);
    const action = ctl.dataset.ctl;
    const msg = { type: "climate_manager/zone/control", zone_id: zoneId, action };
    if (action === "force" && this._pending !== null) msg.target = this._pending;
    this._pending = null;
    this._ws(msg);
  }
}

/* The house's daily control, shaped by what really heats it.
 * One boiler for the whole house: a single card (the boiler follows the
 * highest zone target, so one setpoint and one Auto / Forcer / Couper drive
 * every zone it covers). Equipments per zone (heat pumps): one zone card each.
 *   type: custom:climate-manager-control-card
 *   zones: [{zone: rdc, name: RDC, icon: mdi:sofa-outline}, …]  (default: every zone) */
class ClimateManagerControlCard extends ClimateManagerDailyCard {
  setConfig(config) { this._config = config || {}; this._pending = null; this._children = {}; }
  static getStubConfig() { return { type: "custom:climate-manager-control-card" }; }
  getCardSize() { return 6; }
  getGridOptions() { return { columns: "full", rows: "auto" }; }
  _zones() {
    const found = Object.keys(this._hass.states).filter((k) => /^sensor\.climate_manager_.+_state$/.test(k) && this._hass.states[k].attributes.zone_id)
      .map((k) => ({ zone: k.slice("sensor.climate_manager_".length, -"_state".length), id: this._hass.states[k].attributes.zone_id }));
    const conf = this._config.zones?.length ? this._config.zones : found.map((z) => ({ zone: z.zone }));
    return conf.map((z) => {
      const st = this._hass.states[`sensor.climate_manager_${z.zone}_state`];
      return { ...z, id: st?.attributes.zone_id, st, name: z.name || st?.attributes.friendly_name?.replace(/^Climate Manager · /, "").replace(/ (état|state)$/i, "") || z.zone };
    }).filter((z) => z.st);
  }
  /** The whole-house boiler when the active mode heats with it alone. */
  _houseBoiler(zones) {
    const p = this._plant()?.attributes || {};
    const mode = (p.modes || []).find((m) => m.id === p.mode_id);
    if (!mode || mode.direction === "cool") return null;
    const inMode = (p.equipments || []).filter((e) => e.in_mode && e.enabled !== false);
    if (!inMode.length || inMode.some((e) => e.kind !== "thermostat")) return null;
    const b = inMode[0];
    return zones.length > 1 && zones.every((z) => (b.zones || []).includes(z.id)) ? b : null;
  }
  set hass(hass) {
    this._hass = hass;
    const zones = this._zones();
    const boiler = this._houseBoiler(zones);
    const layout = boiler ? "house" : "zones";
    if (layout !== this._layout) { this._layout = layout; this.innerHTML = ""; this._card = null; this._grid = null; this._children = {}; this._key = null; }
    if (layout === "zones") { this._paintZones(zones); return; }
    const key = JSON.stringify([...zones.flatMap((z) => [z.st.last_updated, this._hass.states[`sensor.climate_manager_${z.zone}_zone_temperature`]?.state]),
      this._plant()?.last_updated, this._hass.states[boiler.entity]?.last_updated]);
    if (key === this._key) return;
    this._key = key;
    this._paint();
  }
  _paintZones(zones) {
    if (!this._grid) {
      this._grid = document.createElement("div");
      this._grid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:var(--ha-section-grid-row-gap,8px) var(--ha-section-grid-column-gap,8px)";
      this.appendChild(this._grid);
    }
    zones.forEach((z) => {
      let c = this._children[z.zone];
      if (!c) {
        c = document.createElement("climate-manager-zone-card");
        c.setConfig({ zone: z.zone, title: z.name, ...(z.icon ? { icon: z.icon } : {}) });
        this._children[z.zone] = c;
        this._grid.appendChild(c);
      }
      c.hass = this._hass;
    });
  }
  _paint(keep) {
    const zones = this._zones();
    const boiler = this._houseBoiler(zones);
    if (!boiler) return;
    this._mount("heat house");
    const t = boiler.thermostat || {};
    const za = zones.map((z) => ({ ...z, a: z.st.attributes, running: z.st.state === "running", temp: this._hass.states[`sensor.climate_manager_${z.zone}_zone_temperature`]?.state }));
    const controls = [...new Set(za.map((z) => z.a.control || "auto"))];
    const control = controls.length === 1 ? controls[0] : "mixed";
    const wanted = t.wanted ?? Math.max(...za.map((z) => z.a.session?.target ?? z.a.target_temperature ?? z.a.programme?.target ?? -Infinity));
    if (this._pending !== null && !keep && Math.abs(this._pending - wanted) < 0.01) this._pending = null;
    const heating = !!boiler.running && !t.link_lost;
    const badge = t.link_lost ? `<span class="cmd-badge hand"><ha-icon icon="mdi:lan-disconnect"></ha-icon>Injoignable</span>`
      : control === "off" ? `<span class="cmd-badge">Coupé</span>`
      : heating ? `<span class="cmd-badge run"><ha-icon icon="mdi:fire"></ha-icon>Chauffe</span>`
      : boiler.hot_water ? `<span class="cmd-badge"><ha-icon icon="mdi:water-thermometer"></ha-icon>Eau chaude</span>`
      : `<span class="cmd-badge">À température</span>`;
    const temps = za.map((z) => `<div class="cmc-t"><b>${z.temp && !Number.isNaN(Number(z.temp)) ? Number(z.temp).toLocaleString("fr-FR", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : "—"}<small>°</small></b><span>${cmEsc(z.name)}</span></div>`).join("");
    // Programme: once when the zones agree, per zone otherwise
    const progs = za.map((z) => z.a.programme ? `${z.a.programme.name} · ${cmDeg(z.a.programme.target)}` : "Aucun créneau");
    const same = new Set(progs).size === 1;
    const progTxt = same ? cmEsc(progs[0]) : za.map((z, i) => `${cmEsc(z.name)} ${cmEsc(progs[i])}`).join(" · ");
    let now;
    if (control === "force") now = `À la main · ${cmDeg(wanted)} <span>au lieu de ${progTxt}</span>`;
    else if (control === "off") now = `Coupé <span>au lieu de ${progTxt}</span>`;
    else now = `${progTxt} <span>${heating ? "chauffe" : "à température"}</span>`;
    const lines = [`<div class="cmd-line"><ha-icon icon="mdi:calendar-clock"></ha-icon><span class="k">Maintenant</span><span class="v">${now}</span></div>`];
    if (t.link_lost) lines.unshift(cmLinkLine(t));
    const nxt = za.map((z) => z.a.next_change).filter((x) => x?.at).sort((x, y) => new Date(x.at) - new Date(y.at))[0];
    if (nxt) lines.push(`<div class="cmd-line"><ha-icon icon="mdi:clock-outline"></ha-icon><span class="k">${cmTime(nxt.at)}</span><span class="v">${nxt.name ? `${cmEsc(nxt.name)} · ${cmDeg(nxt.target)}` : "fin du programme"}${control !== "auto" ? " <span>retour au programme</span>" : ""}</span></div>`);
    const ret = za.map((z) => z.a.on_return).filter(Boolean)[0];
    if (ret) lines.push(`<div class="cmd-line"><ha-icon icon="mdi:home-import-outline"></ha-icon><span class="k">À ton retour</span><span class="v">${cmEsc(ret.name)} · ${cmDeg(ret.target)}</span></div>`);
    const shown = this._pending ?? wanted;
    const seg = (id, label, on) => `<button data-ctl="${id}" class="${on ? "on" : ""}">${label}</button>`;
    const until = nxt ? ` jusqu'à ${cmTime(nxt.at)}` : "";
    const bannerTxt = control === "force" ? `${cmDeg(wanted)} à la main${until}` : control === "off" ? `Coupé${until}`
      : control === "mixed" ? za.filter((z) => (z.a.control || "auto") !== "auto").map((z) => `${z.name} ${z.a.control === "off" ? "coupé" : "à la main"}`).join(" · ") : "";
    const banner = bannerTxt ? `<div class="cmd-banner"><span><ha-icon icon="mdi:hand-back-right-outline"></ha-icon>${cmEsc(bannerTxt)}</span><button class="cmd-pill" data-ctl="auto">Reprendre le programme</button></div>` : "";
    const sub = `Chaudière${t.observe ? " · son propre programme" : ""}${t.room !== undefined && t.room !== null ? ` · thermostat ${cmDeg(t.room)}` : ""}`;
    this._card.innerHTML = `<style>${CM_DAILY_STYLES}
        .cmc-temps { display: grid; grid-template-columns: repeat(${za.length}, 1fr); gap: 8px; margin-top: 14px; }
        .cmc-t { background: var(--cmd-bg); border-radius: 14px; padding: 10px 14px 9px; }
        .cmc-t b { display: block; font-size: 34px; font-weight: 300; letter-spacing: -.03em; line-height: 1.05; }
        .cmc-t b small { font-size: 18px; color: var(--cmd-muted); margin-left: 1px; }
        .cmc-t span { font-size: 12.5px; font-weight: 600; color: var(--cmd-muted); }
      </style>
      <div class="cmd-top"><div class="cmd-ico"><ha-icon icon="mdi:home-thermometer-outline"></ha-icon></div>
        <div class="cmd-name"><b>${cmEsc(this._config.title || "Toute la maison")}</b><span>${cmEsc(sub)}</span></div>${badge}</div>
      <div class="cmc-temps">${temps}</div>
      <div class="cmd-lines">${lines.join("")}</div>
      <div class="cmd-ctl">
        <div class="cmd-step">
          <button class="cmd-rnd" data-step="-1" title="Baisser"><ha-icon icon="mdi:minus"></ha-icon></button>
          <div class="cmd-setp ${control === "off" ? "dim" : ""}">${cmDeg(shown)}</div>
          <button class="cmd-rnd" data-step="1" title="Monter"><ha-icon icon="mdi:plus"></ha-icon></button>
        </div>
        <div class="cmd-seg">${seg("auto", "Auto", control === "auto")}${seg("force", "Forcer", control === "force")}${seg("off", "Couper", control === "off")}</div>
      </div>${banner}${this._error ? `<div class="cmd-err">${cmEsc(this._error)}</div>` : ""}`;
  }
  async _all(action, target) {
    const zones = this._zones();
    try {
      this._error = null;
      await Promise.all(zones.map((z) => this._hass.callWS({ type: "climate_manager/zone/control", zone_id: z.id, action, ...(target !== undefined ? { target } : {}) })));
    } catch (err) { this._error = err?.message || "Commande refusée"; this._paint(true); }
  }
  _onClick(e) {
    if (this._layout !== "house") return;
    const step = e.target.closest("[data-step]");
    if (step) {
      const t = this._houseBoiler(this._zones())?.thermostat || {};
      const base = this._pending ?? t.wanted ?? 20;
      this._pending = Math.min(30, Math.max(10, Math.round((Number(base) + 0.5 * Number(step.dataset.step)) * 2) / 2));
      this._paint(true);
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this._all("force", this._pending), 1200);
      return;
    }
    const ctl = e.target.closest("[data-ctl]");
    if (!ctl || (ctl.classList.contains("on") && ctl.dataset.ctl !== "force")) return;
    clearTimeout(this._timer);
    const action = ctl.dataset.ctl;
    const target = action === "force" ? (this._pending ?? this._houseBoiler(this._zones())?.thermostat?.wanted ?? undefined) : undefined;
    this._pending = null;
    this._all(action, target ?? undefined);
  }
}

/* What really heats or cools the house now, in plain words: the operating
 * mode, and what each equipment does on its own when Climate Manager does
 * not drive it (the boiler keeps its own programme in observation or off). */
const cmIsOn = (st) => !!st && !["off", "unavailable", "unknown"].includes(st.state);
const cmJoin = (names) => names.length > 1 ? `${names.slice(0, -1).join(", ")} et ${names[names.length - 1]}` : names[0] || "";
const cmModeLook = (m, plantEqs) => {
  const kinds = (m.equipment_ids || []).map((id) => plantEqs.find((e) => e.id === id)?.kind).filter(Boolean);
  if (m.direction === "cool") return { icon: "mdi:snowflake", sub: "l'été" };
  if (kinds.some((k) => k !== "heat_pump")) return { icon: "mdi:water-boiler", sub: kinds.includes("heat_pump") ? "grand froid" : "l'hiver" };
  return { icon: "mdi:heat-pump-outline", sub: "mi-saison" };
};
function cmHouseStory(hass) {
  const st = hass.states[CM_MODE_ENTITY];
  if (!st) return null;
  const a = st.attributes;
  const eqs = (a.equipments || []).filter((e) => e.enabled !== false);
  const mode = (a.modes || []).find((m) => m.id === a.mode_id) || null;
  const boiler = eqs.find((e) => e.kind === "thermostat");
  const t = boiler?.thermostat || {};
  const clims = eqs.filter((e) => e.kind !== "thermostat");
  const climsOn = clims.filter((e) => cmIsOn(hass.states[e.entity]));
  const boilerOwn = !!boiler && t.schedule_on !== false && (!mode || !boiler.in_mode || t.observe);
  const boilerTarget = t.target_in_force ?? t.setpoint;
  const flame = boiler?.running ? " · flamme allumée" : "";
  const cool = mode?.direction === "cool";
  const s = { mode, cls: cool ? "cool" : "heat", truth: [] };
  if (!mode) {
    s.lead = "Climate Manager ne pilote rien pour l'instant.";
    if (boilerOwn) {
      s.icon = "mdi:water-boiler"; s.title = "La chaudière chauffe la maison";
      s.sub = `Son propre programme · ${cmDeg(boilerTarget, 0)}${flame}`;
      s.truth.push(`<b>La chaudière chauffe quand même</b> avec son propre programme (${cmDeg(boilerTarget, 0)}).`);
    } else if (climsOn.length) {
      s.icon = "mdi:air-conditioner"; s.title = `${cmJoin(climsOn.map((e) => e.name))} ${climsOn.length > 1 ? "sont allumées" : "est allumée"}`;
      s.sub = "Réglée à la main";
    } else {
      s.icon = "mdi:power"; s.cls = "off"; s.title = "Rien ne chauffe la maison"; s.sub = "Tout est éteint";
    }
    if (clims.length) s.truth.push(climsOn.length ? `${cmJoin(climsOn.map((e) => e.name))} ${climsOn.length > 1 ? "sont allumées" : "est allumée"}, réglée${climsOn.length > 1 ? "s" : ""} à la main.` : "Les clims sont éteintes.");
    return s;
  }
  const inMode = eqs.filter((e) => e.in_mode);
  const running = inMode.filter((e) => e.running);
  if (boiler && boiler.in_mode) {
    s.icon = "mdi:water-boiler"; s.title = "La chaudière chauffe la maison";
    if (t.observe) {
      s.sub = `Son propre programme · ${cmDeg(boilerTarget, 0)}${flame}`;
      s.lead = `Mode ${mode.name}, mais la chaudière est encore en observation.`;
      s.truth.push(`Elle suit son propre programme (${cmDeg(boilerTarget, 0)}). Climate Manager voudrait <b>${cmDeg(t.wanted, 0)}</b>, sans rien écrire.`);
    } else {
      s.sub = `Climate Manager · ${cmDeg(t.wanted, 0)}${flame}`;
      s.lead = `Climate Manager règle la chaudière à <b>${cmDeg(t.wanted, 0)}</b>.`;
    }
  } else {
    const names = inMode.map((e) => e.name);
    const all = names.length > 1 && names.every((n) => /^clim/i.test(n));
    const who = all ? "Les clims" : cmJoin(names) || "Aucun appareil";
    const plural = names.length > 1;
    s.icon = cool ? "mdi:snowflake" : "mdi:air-conditioner";
    s.title = `${who} ${cool ? (plural ? "rafraîchissent" : "rafraîchit") : (plural ? "chauffent" : "chauffe")} la maison`;
    s.sub = running.length ? `${cmJoin(running.map((e) => e.name))} en marche` : "À température";
    const many = running.length > 1;
    s.lead = running.length ? `${cmJoin(running.map((e) => e.name))} ${cool ? (many ? "refroidissent" : "refroidit") : (many ? "chauffent" : "chauffe")} en ce moment.` : "Tout est à température.";
  }
  if (boiler && !boiler.in_mode) {
    if (t.observe && t.schedule_on !== false) s.truth.push(`La chaudière suit toujours son propre programme (${cmDeg(boilerTarget, 0)}).`);
    else if (!t.observe) s.truth.push("La chaudière est mise en veille.");
  }
  return s;
}

/** The house: who heats or cools it (the operating mode), and the plain truth. */
class ClimateManagerHouseCard extends ClimateManagerDailyCard {
  setConfig(config) { this._config = config || {}; }
  static getStubConfig() { return { type: "custom:climate-manager-house-card" }; }
  _watch() {
    const eqs = this._plant()?.attributes.equipments || [];
    return [CM_MODE_ENTITY, ...eqs.map((e) => e.entity)].filter(Boolean);
  }
  _paint(keep) {
    const st = this._plant();
    const s = st && cmHouseStory(this._hass);
    this._mount(!s ? "off" : s.mode ? s.cls : "off");
    if (!s) { this._card.innerHTML = `<style>${CM_DAILY_STYLES}</style><div>Climate Manager indisponible.</div>`; return; }
    const a = st.attributes;
    const eqs = a.equipments || [];
    const options = a.options || [];
    const offName = options.find((o) => !(a.modes || []).some((m) => m.name === o)) || "Personne";
    const opt = (name, sub, icon, on) => `<button class="cmd-opt ${on ? "on" : ""}" data-option="${cmEsc(name)}">
        <ha-icon icon="${icon}"></ha-icon><b>${cmEsc(name)}</b><span>${cmEsc(sub)}</span></button>`;
    const opts = (a.modes || []).map((m) => { const l = cmModeLook(m, eqs); return opt(m.name, l.sub, l.icon, m.id === a.mode_id); }).join("")
      + opt(offName, "chacun en manuel", "mdi:hand-back-right-outline", !a.mode_id);
    const pending = this._pendingOption ? `<div class="cmd-note"><ha-icon icon="mdi:timer-sand"></ha-icon><span>Passage à ${cmEsc(this._pendingOption)}…</span></div>` : "";
    if (!keep && this._pendingOption && st.state === this._pendingOption) this._pendingOption = null;
    if (this._config.compact) {
      const odd = s.truth.filter((x) => /quand même|toujours|à la main/.test(x));
      this._card.innerHTML = `<style>${CM_DAILY_STYLES}
          .cmd-opts.cmp { grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); margin-top: 12px; }
          .cmd-opts.cmp .cmd-opt { flex-direction: row; align-items: center; gap: 8px; padding: 9px 10px; }
          .cmd-opts.cmp .cmd-opt ha-icon { margin: 0; --mdc-icon-size: 18px; }
          .cmd-opts.cmp .cmd-opt span { display: none; }
          .cmd-opts.cmp .cmd-opt b { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        </style>
        <div class="cmd-name"><b>${cmEsc(this._config.title || "Mode de la saison")}</b><span>Ce que Climate Manager démarre pour chauffer ou rafraîchir</span></div>
        <div class="cmd-opts cmp">${opts}</div>
        ${odd.length ? `<div class="cmd-note cmd-truth"><ha-icon icon="mdi:information-outline"></ha-icon><span>${odd.join(" ")}</span></div>` : ""}
        ${pending}${this._error ? `<div class="cmd-err">${cmEsc(this._error)}</div>` : ""}`;
      return;
    }
    this._card.innerHTML = `<style>${CM_DAILY_STYLES}</style>
      <div class="cmd-top"><div class="cmd-ico"><ha-icon icon="mdi:home-thermometer-outline"></ha-icon></div>
        <div class="cmd-name"><b>${cmEsc(this._config.title || "Qui chauffe la maison ?")}</b><span>Climate Manager démarre et règle ce que tu choisis ici</span></div></div>
      <div class="cmd-opts">${opts}</div>
      <div class="cmd-note cmd-truth"><ha-icon icon="mdi:information-outline"></ha-icon><span>${s.lead} ${s.truth.join(" ")}</span></div>
      ${pending}${this._error ? `<div class="cmd-err">${cmEsc(this._error)}</div>` : ""}`;
  }
  async _onClick(e) {
    const b = e.target.closest("button[data-option]");
    if (!b || b.classList.contains("on")) return;
    this._pendingOption = b.dataset.option;
    this._paint(true);
    try {
      this._error = null;
      await this._hass.callService("select", "select_option", { entity_id: CM_MODE_ENTITY, option: b.dataset.option });
    } catch (err) {
      this._pendingOption = null; this._error = err?.message || "Commande refusée"; this._paint(true);
    }
  }
}

/** Home screen: one line for who heats the house, the rooms' temperatures,
 * and what comes next. Tap: the climate page.
 *   type: custom:climate-manager-summary-card
 *   zones: [{zone: rdc, name: RDC}, …]   (default: every zone)
 *   path: /ma-maison/clims */
class ClimateManagerSummaryCard extends ClimateManagerDailyCard {
  setConfig(config) { this._config = config || {}; }
  static getStubConfig() { return { type: "custom:climate-manager-summary-card" }; }
  getCardSize() { return 3; }
  _zones() {
    if (this._config.zones?.length) return this._config.zones.map((z) => ({ slug: z.zone, name: z.name || z.zone }));
    return Object.keys(this._hass.states).filter((k) => /^sensor\.climate_manager_.+_state$/.test(k) && this._hass.states[k].attributes.zone_id)
      .map((k) => ({ slug: k.slice("sensor.climate_manager_".length, -"_state".length), name: this._hass.states[k].attributes.friendly_name?.replace(/^Climate Manager · /, "").replace(/ (état|state)$/i, "") }));
  }
  _watch() {
    const eqs = this._plant()?.attributes.equipments || [];
    const zones = this._hass ? this._zones() : [];
    return [CM_MODE_ENTITY, ...eqs.map((e) => e.entity), ...zones.flatMap((z) => [`sensor.climate_manager_${z.slug}_state`, `sensor.climate_manager_${z.slug}_zone_temperature`])].filter(Boolean);
  }
  _paint() {
    const s = cmHouseStory(this._hass);
    // Boiler mode: say what it does right now (burning or idle), not only who heats
    const boiler = (this._plant()?.attributes.equipments || []).find((e) => e.kind === "thermostat" && e.enabled !== false);
    if (s && boiler && s.icon === "mdi:water-boiler" && boiler.thermostat?.link_lost) {
      s.title = "Chaudière injoignable"; s.icon = "mdi:lan-disconnect"; s.cls = "off";
      s.sub = "Le thermostat garde sa dernière consigne reçue";
    } else if (s && boiler && s.icon === "mdi:water-boiler") {
      s.title = boiler.running ? "Chaudière allumée" : boiler.hot_water ? "Chaudière : eau chaude" : "Chaudière en veille";
      s.sub = s.sub.replace(" · flamme allumée", "").replace(/^Climate Manager · /, "Consigne ");
      if (boiler.running) s.icon = "mdi:fire";
      else { s.cls = "off"; if (boiler.hot_water) s.icon = "mdi:water-thermometer"; }
    }
    this._mount(`${!s ? "off" : s.cls} summary`);
    if (!s) { this._card.innerHTML = `<style>${CM_DAILY_STYLES}</style><div>Climate Manager indisponible.</div>`; return; }
    const zones = this._zones();
    const temps = zones.map((z) => {
      const v = this._hass.states[`sensor.climate_manager_${z.slug}_zone_temperature`]?.state;
      return `<div class="cmd-fact"><b>${cmDeg(v)}</b><span>${cmEsc(z.name)}</span></div>`;
    }).join("");
    let foot;
    if (!s.mode) foot = `<ha-icon icon="mdi:hand-back-right-outline"></ha-icon><span>Climate Manager ne pilote rien</span>`;
    else {
      const attrs = zones.map((z) => this._hass.states[`sensor.climate_manager_${z.slug}_state`]?.attributes || {});
      const ret = attrs.map((x) => x.on_return).filter(Boolean);
      const nxt = attrs.map((x) => x.next_change).filter((x) => x?.at).sort((x, y) => new Date(x.at) - new Date(y.at))[0];
      if (ret.length) foot = `<ha-icon icon="mdi:home-export-outline"></ha-icon><span>Maison vide · à ton retour <b>${cmDeg(Math.max(...ret.map((x) => x.target)), 0)}</b></span>`;
      else if (nxt) foot = `<ha-icon icon="mdi:clock-outline"></ha-icon><span>${cmTime(nxt.at)} · <b>${nxt.name ? `${cmEsc(nxt.name)} ${cmDeg(nxt.target, 0)}` : "fin du programme"}</b></span>`;
      else foot = `<ha-icon icon="mdi:calendar-check-outline"></ha-icon><span>Mode ${cmEsc(s.mode.name)}</span>`;
    }
    this._card.innerHTML = `<style>${CM_DAILY_STYLES}</style>
      <div class="cmd-top"><div class="cmd-ico"><ha-icon icon="${s.icon}"></ha-icon></div>
        <div class="cmd-name"><b>${cmEsc(s.title)}</b><span>${cmEsc(s.sub)}</span></div>
        <ha-icon class="cmd-chev" icon="mdi:chevron-right"></ha-icon></div>
      ${temps ? `<div class="cmd-facts cmd-facts-${Math.min(zones.length, 4)}">${temps}</div>` : ""}
      <div class="cmd-next">${foot}</div>`;
  }
  _onClick() { cmNavigate(this._config.path || "/ma-maison/clims"); }
}

/** An equipment: what it does, what Climate Manager wants from it. */
class ClimateManagerEquipmentCard extends ClimateManagerDailyCard {
  setConfig(config) {
    if (!config?.equipment) throw new Error("Required: `equipment` (equipment id, e.g. 'boiler')");
    this._config = config;
  }
  static getStubConfig() { return { type: "custom:climate-manager-equipment-card", equipment: "boiler" }; }
  _eq() { return (this._plant()?.attributes.equipments || []).find((e) => e.id === this._config.equipment); }
  _watch() {
    const eq = this._eq();
    return [CM_MODE_ENTITY, eq?.entity, this._config.hot_water, this._config.hot_water_temp, ...(this._config.facts || []).map((f) => f.entity)].filter(Boolean);
  }
  _fmt(entityId) {
    const s = this._hass.states[entityId];
    if (!s || s.state === "unknown" || s.state === "unavailable") return "—";
    if (this._hass.formatEntityState) return this._hass.formatEntityState(s);
    return `${s.state}${s.attributes.unit_of_measurement ? ` ${s.attributes.unit_of_measurement}` : ""}`;
  }
  _paint() {
    const plant = this._plant()?.attributes || {};
    const eq = this._eq();
    const boiler = eq?.kind === "thermostat";
    this._mount(!eq || !eq.enabled ? "off" : boiler ? "heat" : eq.running && plant.direction === "cool" ? "cool" : "heat");
    if (!eq) { this._card.innerHTML = `<style>${CM_DAILY_STYLES}</style><div>Équipement ${cmEsc(this._config.equipment)} introuvable.</div>`; return; }
    const zones = plant.zones || [];
    const where = zones.length > 1 && zones.every((z) => eq.zones.includes(z.id)) ? "Toute la maison"
      : zones.filter((z) => eq.zones.includes(z.id)).map((z) => z.name).join(", ") || "Aucune zone";
    const modesWith = (plant.modes || []).filter((m) => (m.equipments || []).includes(eq.name)).map((m) => m.name);
    const icon = this._config.icon || (boiler ? "mdi:water-boiler" : eq.kind === "heat_pump" ? "mdi:air-conditioner" : "mdi:radiator");
    let badge; let note;
    if (!eq.enabled) {
      badge = `<span class="cmd-badge">Hors service</span>`;
      note = ["mdi:power-plug-off-outline", "Climate Manager ne le démarre pas."];
    } else if (boiler) {
      const t = eq.thermostat || {};
      badge = t.link_lost ? `<span class="cmd-badge hand"><ha-icon icon="mdi:lan-disconnect"></ha-icon>Injoignable</span>`
        : t.observe ? `<span class="cmd-badge">Observation</span>` : `<span class="cmd-badge run">Piloté</span>`;
      const REASONS = { floor: "aucun créneau", holiday: "vacances", manual: "réglée à la main", standby: "en veille" };
      const why = t.reason ? ` (${cmEsc(REASONS[t.reason] || t.reason)})` : "";
      note = t.link_lost
        ? ["mdi:lan-disconnect", `Liaison perdue${t.link_lost_since_ts ? ` depuis ${cmTime(new Date(t.link_lost_since_ts * 1000).toISOString())}` : ""} · Climate Manager voudrait <b>${cmDeg(t.wanted)}</b>, le thermostat garde sa dernière consigne reçue`]
        : t.observe
        ? ["mdi:eye-outline", `Climate Manager voudrait <b>${cmDeg(t.wanted)}</b>${why} · le thermostat suit son propre programme : <b>${cmDeg(t.target_in_force ?? t.setpoint)}</b>`]
        : ["mdi:thermostat", `Consigne <b>${cmDeg(t.wanted)}</b>${why} · maison ${cmDeg(t.house ?? t.room)}`
          + (t.target != null && t.target !== t.wanted ? ` · thermostat réglé à ${cmDeg(t.target)} (son capteur, dans l'entrée : ${cmDeg(t.room)})` : "")];
    } else {
      const clim = eq.entity ? this._hass.states[eq.entity] : null;
      const on = clim && clim.state !== "off" && clim.state !== "unavailable";
      badge = eq.running ? `<span class="cmd-badge run">${plant.direction === "cool" ? "Refroidit" : "Chauffe"}</span>`
        : plant.mode_id && !eq.in_mode ? `<span class="cmd-badge">Pas dans ce mode</span>`
        : `<span class="cmd-badge">${on ? "Allumée" : "Éteinte"}</span>`;
      note = on
        ? ["mdi:air-conditioner", `${cmEsc(this._fmt(eq.entity))} · consigne <b>${cmDeg(clim.attributes.temperature)}</b> · sonde ${cmDeg(clim.attributes.current_temperature)}`]
        : ["mdi:power", modesWith.length ? `Éteinte · sert en mode ${cmEsc(modesWith.join(", "))}` : "Éteinte · dans aucun mode"];
    }
    const factValue = (f) => {
      const st = this._hass.states[f.entity]?.state;
      return st === "on" && f.on ? f.on : st === "off" && f.off ? f.off : this._fmt(f.entity);
    };
    const facts = (this._config.facts || []).map((f) => `<div class="cmd-fact"><b>${cmEsc(factValue(f))}</b><span>${cmEsc(f.name || this._hass.states[f.entity]?.attributes.friendly_name || f.entity)}</span></div>`).join("");
    const hw = this._config.hot_water ? `<span><ha-icon icon="mdi:water-thermometer" style="--mdc-icon-size:17px;color:var(--cmd-accent)"></ha-icon> Eau chaude <b>${cmEsc(this._fmt(this._config.hot_water))}</b>${this._config.hot_water_temp && this._fmt(this._config.hot_water_temp) !== "—" ? ` <span class="muted">· ballon ${cmEsc(this._fmt(this._config.hot_water_temp))}</span>` : ""}</span>` : "";
    const link = this._config.link ? `<button class="cmd-link" data-path="${cmEsc(this._config.link.path)}">${cmEsc(this._config.link.label || "Détails")}<ha-icon icon="mdi:chevron-right"></ha-icon></button>` : "";
    this._card.innerHTML = `<style>${CM_DAILY_STYLES}</style>
      <div class="cmd-top"><div class="cmd-ico"><ha-icon icon="${cmEsc(icon)}"></ha-icon></div>
        <div class="cmd-name"><b>${cmEsc(this._config.title || eq.name)}</b><span>${cmEsc(this._config.subtitle || where)}</span></div>${badge}</div>
      <div class="cmd-note"><ha-icon icon="${note[0]}"></ha-icon><span>${note[1]}</span></div>
      ${facts ? `<div class="cmd-facts">${facts}</div>` : ""}
      ${hw || link ? `<div class="cmd-foot">${hw}${link}</div>` : ""}`;
  }
  _onClick(e) {
    const l = e.target.closest("[data-path]");
    if (l) cmNavigate(l.dataset.path);
  }
}

customElements.define("climate-manager-zone-card", ClimateManagerZoneCard);
customElements.define("climate-manager-control-card", ClimateManagerControlCard);
customElements.define("climate-manager-house-card", ClimateManagerHouseCard);
customElements.define("climate-manager-summary-card", ClimateManagerSummaryCard);
customElements.define("climate-manager-equipment-card", ClimateManagerEquipmentCard);

customElements.define("climate-manager-card", DelormejClimateCard);
customElements.define("climate-manager-status-card", DelormejClimateStatusCard);
customElements.define("climate-manager-pilotage-card", DelormejClimatePilotageCard);
customElements.define("climate-manager-manual-card", DelormejClimateManualCard);
customElements.define("climate-manager-profiles-card", DelormejClimateProfilesCard);
customElements.define("climate-manager-sessions-card", DelormejClimateSessionsCard);
customElements.define("climate-manager-mode-card", ClimateManagerModeCard);

window.customCards = window.customCards || [];
[
  {
    type: "climate-manager-card",
    name: "Climate Manager Card",
    description: "Carte tout-en-un Climate Manager.",
  },
  {
    type: "climate-manager-status-card",
    name: "Climate Manager — État actuel",
    description: "Widget Climate Manager séparé : état actuel.",
  },
  {
    type: "climate-manager-pilotage-card",
    name: "Climate Manager — Pilotage & état",
    description: "Widget Climate Manager séparé : état actuel + pilotage automatique.",
  },
  {
    type: "climate-manager-profiles-card",
    name: "Climate Manager — Profils",
    description: "Widget Climate Manager séparé : profils.",
  },
  {
    type: "climate-manager-mode-card",
    name: "Climate Manager — Mode",
    description: "Mode de fonctionnement de la maison (chaudière, climatisation…).",
  },
  { type: "climate-manager-zone-card", name: "Climate Manager — Pièce", description: "Température, programme en cours et suivant, consigne, Auto / Forcer / Couper." },
  { type: "climate-manager-control-card", name: "Climate Manager — Pilotage", description: "Toute la maison quand la chaudière chauffe seule, une carte par pièce sinon." },
  { type: "climate-manager-house-card", name: "Climate Manager — Maison", description: "Qui chauffe ou refroidit la maison, et ce qui se passe vraiment." },
  { type: "climate-manager-summary-card", name: "Climate Manager — Accueil", description: "Une ligne pour l'accueil : qui chauffe, les températures, la suite." },
  { type: "climate-manager-equipment-card", name: "Climate Manager — Équipement", description: "Ce que fait un équipement et ce que Climate Manager en attend." },
  {
    type: "climate-manager-sessions-card",
    name: "Climate Manager — Sessions",
    description: "Widget Climate Manager séparé : sessions récentes.",
  },
].forEach((card) => window.customCards.push({ ...card, preview: false }));

console.info(
  "%c CLIMATE-MANAGER-CARD %c v0.19.0 ",
  "color: white; background: #28a745; font-weight: 700;",
  "color: #28a745; background: white; font-weight: 700;"
);
