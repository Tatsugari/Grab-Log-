(function () {
  let port = null;
  let writer = null;
  let reader = null;
  let selectedToolId = null;
  let pendingAction = null;
  let pendingOwnerCard = null;
  let rxBuffer = "";
  let listening = false;
  let lastTxKey = "";
  let lastTxAt = 0;
  let isAlarmActive = false;
  let isSystemLocked = false;
  let isTransactionBusy = false;
  let alarmStartedAt = null;
  let alarmToolId = null;
  let alarmKind = "THEFT"; // THEFT | DOOR
  let writeQueue = Promise.resolve();
  let heartbeatTimer = null;
  let armTimeout = null;
  let lastSerialActivity = 0;
  let reconnecting = false;
  let statusPollTimer = null;
  let statusPollAbort = null;
  let pageListenersBound = false;
  let lastScannedUid = "";
  let lastScanTimestamp = 0;
  /** @type {Object.<string, string>} toolId -> borrower UID */
  let borrowedTools = {};

  const TOOL_NAMES = { "TD-001": "Consumables", "TD-002": "Screwdriver", "TD-003": "Hammer" };
  const CONSUMABLE_IDS = { "TD-001": true, "1": true, "SLOT1": true };
  const ARM_TIMEOUT_MS = 25000;
  const HEARTBEAT_MS = 5000;
  const STATUS_POLL_MS = 4000;

  function isConsumable(toolId) {
    if (!toolId) return false;
    var id = String(toolId).toUpperCase().trim();
    return !!CONSUMABLE_IDS[id] || id === "TD-001";
  }

  function slotForTool(toolId) {
    if (!toolId) return "1";
    var id = String(toolId).toUpperCase().trim();
    if (id === "TD-001" || id === "1") return "1";
    if (id === "TD-002" || id === "2") return "2";
    if (id === "TD-003" || id === "3") return "3";
    var m = id.match(/(\d+)/);
    if (m) {
      var n = parseInt(m[1], 10);
      if (n >= 1 && n <= 3) return String(n);
    }
    return "1";
  }

  function toolIdFromSlotOrCode(raw) {
    if (!raw) return "";
    var s = String(raw).trim().toUpperCase();
    if (s === "1" || s === "SLOT1") return "TD-001";
    if (s === "2" || s === "SLOT2") return "TD-002";
    if (s === "3" || s === "SLOT3") return "TD-003";
    if (/^TD-\d+/.test(s)) return s;
    return s;
  }

  function setStatus(text, ok) {
    var el = document.getElementById("kiosk-status");
    if (!el) return;
    el.textContent = text;
    el.style.color = ok === false ? "#ef4444" : ok === true ? "#22c55e" : "#8a8a8a";
  }

  function setConnBanner(text, disconnected) {
    var el = document.getElementById("kiosk-conn-banner");
    if (!el) {
      el = document.createElement("div");
      el.id = "kiosk-conn-banner";
      el.style.cssText = "display:none;width:100%;text-align:center;padding:8px 12px;font-size:12px;font-weight:700;border-radius:8px;margin-bottom:10px;";
      var bar = document.getElementById("kiosk-bar");
      if (bar && bar.parentNode) bar.parentNode.insertBefore(el, bar);
    }
    if (!text) {
      el.style.display = "none";
      return;
    }
    el.style.display = "block";
    el.textContent = text;
    el.style.background = disconnected ? "rgba(239,68,68,0.2)" : "rgba(34,197,94,0.15)";
    el.style.color = disconnected ? "#ef4444" : "#22c55e";
    el.style.border = "1px solid " + (disconnected ? "#ef4444" : "#22c55e");
  }

  function isConnected() {
    return !!(port && writer && reader);
  }

  function clearConnection() {
    listening = false;
    rxBuffer = "";
    stopHeartbeat();
    try { if (reader) reader.cancel(); } catch (e) {}
    try { if (writer) writer.close(); } catch (e) {}
    try { if (port) port.close(); } catch (e) {}
    reader = null;
    writer = null;
    port = null;
  }

  function cleanRfid(val) {
    if (!val) return "";
    var s = String(val).replace(/[^0-9A-Fa-f]/g, "").toUpperCase();
    if (s.length > 0 && s.length <= 2 && /^\d+$/.test(s)) return "";
    return s;
  }


  const DEBUG_PREFIXES = ["[TARE]", "[DEBUG]", "[TEST]", "[CAL]", "[SYSTEM]", "===="];
  let armCountdownTimer = null;
  let armSecondsLeft = 0;
  let doorCountdownTimer = null;
  let systemState = "LOCKED / IDLE";


  function isBorrowed(toolId) {
    if (!toolId) return false;
    var id = String(toolId).toUpperCase().trim();
    if (borrowedTools[id]) return true;
    // also accept numeric slot keys
    var slot = slotForTool(id);
    if (slot === "1" && borrowedTools["TD-001"]) return true;
    if (slot === "2" && borrowedTools["TD-002"]) return true;
    if (slot === "3" && borrowedTools["TD-003"]) return true;
    return false;
  }

  function markBorrowed(toolId, uid) {
    var id = toolIdFromSlotOrCode(toolId);
    if (!id) return;
    borrowedTools[id] = cleanRfid(uid) || borrowedTools[id] || "UNKNOWN";
    console.log("[SYNC] borrowedTools +", id, borrowedTools[id]);
  }

  function markAvailable(toolId) {
    var id = toolIdFromSlotOrCode(toolId);
    if (!id) return;
    delete borrowedTools[id];
    console.log("[SYNC] borrowedTools -", id);
  }

  function showReturnMismatchBanner(toolId, expectedG, liveG) {
    var ban = document.getElementById("arm-banner");
    if (!ban) return;
    ban.style.display = "flex";
    ban.style.background = "rgba(245,158,11,0.15)";
    ban.style.borderColor = "#f59e0b";
    var t = document.getElementById("arm-banner-title");
    var s = document.getElementById("arm-banner-sub");
    if (t) {
      t.style.color = "#f59e0b";
      t.textContent = "Weight mismatch — door held open";
    }
    if (s) {
      s.textContent = "Got " + (liveG || "?") + "g, expected " + (expectedG || "?") + "g ±25g on " +
        (TOOL_NAMES[toolId] || toolId) + ". Swap with the registered tool.";
    }
    if (typeof setSystemState === "function") setSystemState("WAITING FOR RETURN");
  }

  function showVerifyingReturn(toolId, liveG) {
    var t = document.getElementById("arm-banner-title");
    var s = document.getElementById("arm-banner-sub");
    var ban = document.getElementById("arm-banner");
    if (ban) {
      ban.style.display = "flex";
      ban.style.background = "rgba(34,197,94,0.12)";
      ban.style.borderColor = "#22c55e";
    }
    if (t) {
      t.style.color = "#22c55e";
      t.textContent = "Valid weight detected — verifying…";
    }
    if (s) s.textContent = (liveG || "?") + "g on " + (TOOL_NAMES[toolId] || toolId) + " — hold steady 3 seconds";
  }

  function showWaitingReturn(toolId) {
    var ban = document.getElementById("arm-banner");
    if (!ban) return;
    ban.style.display = "flex";
    ban.style.background = "rgba(255,204,0,0.12)";
    ban.style.borderColor = "#ffcc00";
    var t = document.getElementById("arm-banner-title");
    var s = document.getElementById("arm-banner-sub");
    if (t) {
      t.style.color = "#ffcc00";
      t.textContent = "Main door open — place tool in slot";
    }
    if (s) s.textContent = (TOOL_NAMES[toolId] || toolId) + " — place the registered tool and wait for verification";
    if (typeof setSystemState === "function") setSystemState("WAITING FOR RETURN");
  }


  function isDebugLine(line) {
    var t = (line || "").trim();
    for (var i = 0; i < DEBUG_PREFIXES.length; i++) {
      if (t.indexOf(DEBUG_PREFIXES[i]) === 0) return true;
    }
    return false;
  }

  function appendConsole(dir, text) {
    var el = document.getElementById("serial-console");
    if (!el) return;
    var ts = new Date().toLocaleTimeString();
    el.textContent += "[" + ts + "] " + dir + " " + text + "\n";
    // Cap to last ~200 lines to avoid browser lag
    var lines = el.textContent.split("\n");
    if (lines.length > 220) {
      el.textContent = lines.slice(-200).join("\n");
    }
    el.scrollTop = el.scrollHeight;
  }

  function setSerialBadge(connected) {
    var el = document.getElementById("serial-badge");
    if (!el) return;
    if (connected) {
      el.textContent = "● Connected";
      el.style.background = "rgba(34,197,94,0.2)";
      el.style.color = "#22c55e";
    } else {
      el.textContent = "● Disconnected";
      el.style.background = "#2a2a2a";
      el.style.color = "#8a8a8a";
    }
  }

  function setSystemState(state) {
    systemState = state || "LOCKED / IDLE";
    var el = document.getElementById("system-state-pill");
    if (!el) return;
    el.textContent = systemState;
    var s = systemState.toUpperCase();
    if (s.indexOf("ALARM") >= 0 || s.indexOf("SECURITY") >= 0) {
      el.style.background = "rgba(239,68,68,0.25)"; el.style.color = "#fecaca";
    } else if (s.indexOf("ARMED") >= 0 || s.indexOf("WAITING") >= 0) {
      el.style.background = "rgba(255,204,0,0.2)"; el.style.color = "#ffcc00";
    } else {
      el.style.background = "#1f2937"; el.style.color = "#e5e7eb";
    }
  }

  function showArmBanner(title, seconds) {
    var ban = document.getElementById("arm-banner");
    if (!ban) return;
    ban.style.display = "flex";
    var t = document.getElementById("arm-banner-title");
    var s = document.getElementById("arm-banner-sub");
    if (t) t.textContent = title || "Present RFID Tag on Kiosk";
    if (s) s.textContent = (seconds || 25) + "s remaining";
  }

  function hideArmBanner() {
    var ban = document.getElementById("arm-banner");
    if (ban) ban.style.display = "none";
    if (armCountdownTimer) { clearInterval(armCountdownTimer); armCountdownTimer = null; }
  }

  function startArmCountdown(seconds) {
    armSecondsLeft = seconds || 25;
    showArmBanner(
      pendingAction === "RETURN"
        ? ("Present borrower RFID — RETURN " + (selectedToolId || ""))
        : ("Present RFID Tag on Kiosk — BORROW " + (selectedToolId || "")),
      armSecondsLeft
    );
    if (armCountdownTimer) clearInterval(armCountdownTimer);
    armCountdownTimer = setInterval(function () {
      armSecondsLeft -= 1;
      var s = document.getElementById("arm-banner-sub");
      if (s) s.textContent = armSecondsLeft + "s remaining";
      if (armSecondsLeft <= 0) { clearInterval(armCountdownTimer); armCountdownTimer = null; }
    }, 1000);
  }

  function showDoorCountdown(mode, sec) {
    var ban = document.getElementById("door-countdown-banner");
    var txt = document.getElementById("door-countdown-text");
    var num = document.getElementById("door-countdown-num");
    if (!ban) return;
    ban.style.display = "block";
    var n = parseInt(sec, 10) || 4;
    if (txt) txt.textContent = mode === "CLOSE"
      ? ("MAIN DOOR CLOSING IN " + n + "s — KEEP HANDS CLEAR")
      : ("MAIN DOOR OPENING IN " + n + "s — STAND CLEAR");
    if (num) num.textContent = String(n);
    if (doorCountdownTimer) clearInterval(doorCountdownTimer);
    doorCountdownTimer = setInterval(function () {
      n -= 1;
      if (num) num.textContent = String(Math.max(n, 0));
      if (txt) txt.textContent = mode === "CLOSE"
        ? ("MAIN DOOR CLOSING IN " + Math.max(n, 0) + "s — KEEP HANDS CLEAR")
        : ("MAIN DOOR OPENING IN " + Math.max(n, 0) + "s — STAND CLEAR");
      if (n <= 0) { clearInterval(doorCountdownTimer); doorCountdownTimer = null; }
    }, 1000);
  }

  function hideDoorCountdown() {
    var ban = document.getElementById("door-countdown-banner");
    if (ban) ban.style.display = "none";
    if (doorCountdownTimer) { clearInterval(doorCountdownTimer); doorCountdownTimer = null; }
  }

  function lockAllActionButtons() {
    document.querySelectorAll(".btn-borrow, .btn-return").forEach(function (b) {
      b.disabled = true; b.style.opacity = "0.55"; b.dataset.wasLocked = "1";
    });
  }


  /** Sequential write queue — never collide on port.writable */
  function sendSerialCommand(cmd) {
    writeQueue = writeQueue.then(async function () {
      if (!writer) throw new Error("No serial writer");
      try {
        var line = cmd.endsWith("\n") ? cmd : cmd + "\n";
        await writer.write(line);
        lastSerialActivity = Date.now();
        console.log("[SERIAL TX]", line.trim());
        if (typeof appendConsole === "function") appendConsole("TX", line.trim());
      } catch (e) {
        console.warn("[SERIAL TX] write glitch:", e);
        setStatus("Serial write warning — check cable", false);
        throw e;
      }
    }).catch(function (e) {
      // keep queue alive after error — do NOT close port
      console.warn("[SERIAL TX] queue error:", e && e.message ? e.message : e);
    });
    return writeQueue;
  }

  /**
   * Full idle reset after CLEAR_ALARM / STATUS:ALARM_CLEARED_* .
   * Does NOT touch Web Serial port/reader/writer.
   */
  function resetToIdle(reason) {
    console.log("[KIOSK] resetToIdle:", reason || "manual");
    isAlarmActive = false;
    isSystemLocked = false;
    isTransactionBusy = false;
    pendingAction = null;
    pendingOwnerCard = null;
    selectedToolId = null;
    lastTxKey = "";
    lastTxAt = 0;
    lastScannedUid = "";
    lastScanTimestamp = 0;
    clearArmTimeout();
    if (typeof hideArmBanner === "function") hideArmBanner();
    if (typeof hideDoorCountdown === "function") hideDoorCountdown();
    if (typeof setSystemState === "function") setSystemState("LOCKED / IDLE");

    // Hide breach overlay
    var modal = document.getElementById("security-breach-modal");
    if (modal) modal.style.display = "none";

    // Clear ALL BREACHED badges (not only the last alarmToolId)
    document.querySelectorAll(".card .badge, [data-tool-id] .badge").forEach(function (badge) {
      if (badge.textContent === "BREACHED") {
        badge.className = badge.dataset.prevClass || "badge available";
        badge.style.background = "";
        badge.style.color = "";
        badge.textContent = badge.dataset.prevText || "AVAILABLE";
      }
    });
    alarmToolId = null;
    alarmStartedAt = null;
    alarmKind = "THEFT";

    unlockAllButtons();
    // Force-enable every borrow/return button (in case lock state was stuck)
    document.querySelectorAll(".btn-borrow, .btn-return, .card button").forEach(function (b) {
      b.disabled = false;
      b.style.opacity = "";
      delete b.dataset.wasLocked;
    });

    var label = document.getElementById("kiosk-selected-tool");
    if (label) label.textContent = "Connect Kiosk, then click Borrow/Return and scan RFID";
    setStatus("System idle — ready for borrow/return", true);
  }

  async function armEsp(mode, toolId, ownerCard) {
    if (!writer) return false;
    try {
      var slot = slotForTool(toolId);
      var cmd;
      if (mode === "RETURN") {
        var clean = cleanRfid(ownerCard);
        if (!clean) {
          setStatus("Cannot arm return — missing borrower RFID hex", false);
          alert("Cannot return: borrower RFID UID is missing.\nOnly the original borrower card can return this tool.");
          return false;
        }
        cmd = "ARM_RETURN:" + slot + ":" + clean + "\n";
      } else {
        cmd = "ARM_BORROW:" + slot + "\n";
      }
      await sendSerialCommand(cmd);
      setStatus("Sent " + cmd.trim() + " → servo slot " + slot, true);
      if (typeof setSystemState === "function") setSystemState(mode === "RETURN" ? "ARMED: RETURN" : "ARMED: BORROW");
      startArmTimeout();
      return true;
    } catch (e) {
      console.error(e);
      setStatus("ESP32 write failed — will try reconnect", false);
      scheduleReconnect();
      return false;
    }
  }

  function startArmTimeout() {
    clearArmTimeout();
    if (typeof startArmCountdown === "function") startArmCountdown(Math.floor(ARM_TIMEOUT_MS / 1000));
    armTimeout = setTimeout(function () {
      if (pendingAction) {
        setStatus("Arm timeout — no card scanned. Click Borrow/Return again.", false);
        pendingAction = null;
        pendingOwnerCard = null;
        selectedToolId = null;
        isTransactionBusy = false;
        if (typeof hideArmBanner === "function") hideArmBanner();
        if (typeof setSystemState === "function") setSystemState("LOCKED / IDLE");
        unlockAllButtons();
      }
    }, ARM_TIMEOUT_MS);
  }

  function clearArmTimeout() {
    if (armTimeout) {
      clearTimeout(armTimeout);
      armTimeout = null;
    }
  }

  function lockButton(toolId) {
    var card = document.querySelector('[data-tool-id="' + toolId + '"]');
    if (!card) return;
    card.querySelectorAll("button").forEach(function (b) {
      b.disabled = true;
      b.style.opacity = "0.6";
      b.dataset.wasLocked = "1";
    });
  }

  function unlockAllButtons() {
    document.querySelectorAll(".card button[data-was-locked]").forEach(function (b) {
      b.disabled = false;
      b.style.opacity = "";
      delete b.dataset.wasLocked;
    });
  }

  async function sendClearAlarm() {
    if (!writer) {
      setStatus("Connect Kiosk first to clear alarm", false);
      return false;
    }
    try {
      await sendSerialCommand("CLEAR_ALARM\n");
      await sendSerialCommand("RESET\n");
      setStatus("Alarm kill sent — CLEAR_ALARM + RESET", true);
      return true;
    } catch (e) {
      console.error(e);
      setStatus("Failed to send CLEAR_ALARM — reconnecting", false);
      scheduleReconnect();
      return false;
    }
  }

  function playSiren() {
    try {
      var ctx = new (window.AudioContext || window.webkitAudioContext)();
      function beep(freq, start, dur) {
        var o = ctx.createOscillator();
        var g = ctx.createGain();
        o.type = "square";
        o.frequency.value = freq;
        g.gain.value = 0.08;
        o.connect(g);
        g.connect(ctx.destination);
        o.start(ctx.currentTime + start);
        o.stop(ctx.currentTime + start + dur);
      }
      beep(880, 0, 0.2);
      beep(440, 0.22, 0.25);
      beep(880, 0.5, 0.2);
      setTimeout(function () { try { ctx.close(); } catch (e) {} }, 1200);
    } catch (e) {
      console.warn("Web Audio siren blocked:", e);
    }
  }

  function ensureBreachModal() {
    var el = document.getElementById("security-breach-modal");
    if (el) return el;
    el = document.createElement("div");
    el.id = "security-breach-modal";
    el.style.cssText = "display:none;position:fixed;inset:0;z-index:9999;background:rgba(120,0,0,0.92);color:#fff;align-items:center;justify-content:center;flex-direction:column;text-align:center;padding:24px;animation:breachPulse 1.2s ease-in-out infinite;";
    el.innerHTML =
      '<div style="font-size:12px;letter-spacing:2px;font-weight:700;background:#fff;color:#b91c1c;padding:6px 12px;border-radius:6px;margin-bottom:16px;">UNAUTHORIZED ACCESS DETECTED</div>' +
      '<div id="breach-title" style="font-size:42px;font-weight:800;margin-bottom:12px;">SECURITY BREACH</div>' +
      '<div id="breach-details" style="font-size:16px;max-width:520px;margin-bottom:8px;line-height:1.5;"></div>' +
      '<div id="breach-time" style="font-size:13px;opacity:0.85;margin-bottom:24px;"></div>' +
      '<button type="button" id="btn-reset-lock" style="background:#fff;color:#b91c1c;border:none;border-radius:8px;padding:14px 22px;font-size:15px;font-weight:800;cursor:pointer;">RESET &amp; LOCK SYSTEM</button>';
    document.body.appendChild(el);
    if (!document.getElementById("breach-pulse-style")) {
      var st = document.createElement("style");
      st.id = "breach-pulse-style";
      st.textContent = "@keyframes breachPulse{0%,100%{background:rgba(120,0,0,0.92)}50%{background:rgba(180,0,0,0.96)}}";
      document.head.appendChild(st);
    }
    document.getElementById("btn-reset-lock").onclick = function () {
      window.Kiosk.clearAlarm();
    };
    return el;
  }

  function markToolBreached(toolId, on) {
    if (!toolId) return;
    var cards = document.querySelectorAll("[data-tool-id], .card");
    cards.forEach(function (card) {
      var id = card.getAttribute("data-tool-id");
      if (!id) {
        var idEl = card.querySelector(".card-id");
        if (idEl) id = idEl.textContent.trim();
      }
      if (!id || id.toUpperCase() !== String(toolId).toUpperCase()) return;
      var badge = card.querySelector(".badge");
      if (!badge) return;
      if (on) {
        badge.dataset.prevClass = badge.className;
        badge.dataset.prevText = badge.textContent;
        badge.className = "badge";
        badge.style.background = "#ef4444";
        badge.style.color = "#fff";
        badge.textContent = "BREACHED";
      } else if (badge.textContent === "BREACHED") {
        badge.className = badge.dataset.prevClass || "badge available";
        badge.style.background = "";
        badge.style.color = "";
        badge.textContent = badge.dataset.prevText || "AVAILABLE";
      }
    });
  }

  function showBreach(kind, toolId, extraDetail) {
    var first = !isAlarmActive;
    isAlarmActive = true;
    isSystemLocked = true;
    alarmKind = kind || "THEFT";
    alarmToolId = toolId || alarmToolId || null;
    if (first) {
      alarmStartedAt = new Date();
      playSiren();
      logSecurityAlert(alarmKind, alarmToolId, { rawMessage: extraDetail || '' });
    }
    var modal = ensureBreachModal();
    var titleEl = document.getElementById("breach-title");
    var detailsEl = document.getElementById("breach-details");
    if (alarmKind === "DOOR") {
      if (titleEl) titleEl.textContent = "MAIN DOOR FORCED OPEN";
      if (detailsEl) detailsEl.textContent =
        "The main cabinet access door lost microswitch contact without an authorized return!";
    } else {
      var tid = alarmToolId || "TD-001";
      var slot = slotForTool(tid);
      var name = TOOL_NAMES[tid] || tid;
      if (titleEl) titleEl.textContent = "SECURITY BREACH";
      if (detailsEl) detailsEl.textContent =
        "Slot " + slot + " (" + name + " - " + tid + ") was removed or tampered with!";
      markToolBreached(tid, true);
    }
    document.getElementById("breach-time").textContent =
      "Detected: " + (alarmStartedAt ? alarmStartedAt.toLocaleString() : "");
    modal.style.display = "flex";
  }

  function hideBreach() {
    // Full state reset so RFID scans work immediately after CLEAR_ALARM
    resetToIdle("hideBreach");
  }

  async function logSecurityAlert(kind, toolId, extra) {
    try {
      var eventType = "THEFT_ALERT";
      var description = "";
      var k = (kind || "THEFT").toUpperCase();
      if (k === "DOOR" || k === "MAIN_DOOR") eventType = "MAIN_DOOR_BREACH";
      else if (k === "STOLEN_SLOT" || k === "SLOT_THEFT") eventType = "STOLEN_SLOT";
      else if (k === "WEIGHT_MISMATCH") eventType = "WEIGHT_MISMATCH";
      else if (k === "RETURN_WEIGHT_MISMATCH") eventType = "RETURN_WEIGHT_MISMATCH";
      else if (k === "UNAUTHORIZED_RETURN") eventType = "UNAUTHORIZED_RETURN";
      if (extra && extra.description) description = extra.description;
      if (extra && extra.rawMessage) description = description || extra.rawMessage;
      await fetch("/api/kiosk/security-alert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          toolId: toolId || "",
          slot: toolId ? slotForTool(toolId) : "",
          toolName: toolId ? (TOOL_NAMES[toolId] || toolId) : "MAIN_DOOR",
          eventType: eventType,
          description: description,
          rawMessage: (extra && extra.rawMessage) || "",
          uid: (extra && extra.uid) || "",
          timestamp: new Date().toISOString()
        })
      });
    } catch (e) {
      console.warn("security log failed", e);
    }
  }

  function clearCardActionButtons(card) {
    card.querySelectorAll(".btn-borrow, .btn-return, .btn-restock, .btn-restock-sent, .borrowed-note").forEach(function (el) {
      el.remove();
    });
  }

  function setConsumableNeedsRestockUI(card, toolId) {
    var badge = card.querySelector(".badge");
    if (badge) {
      badge.className = "badge needsrestock";
      badge.textContent = "EMPTY / STOCK 0";
      badge.style.background = "#f59e0b";
      badge.style.color = "#111";
    }
    clearCardActionButtons(card);
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-restock-sent";
    btn.disabled = true;
    btn.style.cssText = "width:100%;background:#333;color:#f59e0b;border:1px solid #f59e0b;border-radius:7px;padding:10px;font-weight:600;cursor:not-allowed;opacity:0.9;";
    btn.textContent = "EMPTY — RESTOCK IN CONTROL REGISTRY";
    card.appendChild(btn);
  }

  function setConsumableRestockRequestedUI(card) {
    // Same as empty — restock only in Control Registry
    setConsumableNeedsRestockUI(card, "TD-001");
  }

  function setConsumableAvailableUI(card, toolId) {
    var badge = card.querySelector(".badge");
    if (badge) {
      badge.className = "badge available";
      badge.textContent = "AVAILABLE";
      badge.style.background = "";
      badge.style.color = "";
    }
    clearCardActionButtons(card);
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-borrow";
    btn.style.cssText = "width:100%;background:#ffcc00;color:#111;border:none;border-radius:7px;padding:10px;font-weight:600;cursor:pointer;";
    btn.textContent = "BORROW CONSUMABLES";
    btn.onclick = function (e) {
      e.stopPropagation();
      e.preventDefault();
      Kiosk.requestBorrow(toolId);
    };
    card.appendChild(btn);
  }

  function updateCardAfterTx(toolId, action, cardUID) {
    var card = document.querySelector('[data-tool-id="' + toolId + '"]');
    if (!card) {
      document.querySelectorAll(".card").forEach(function (c) {
        var idEl = c.querySelector(".card-id");
        if (idEl && idEl.textContent.trim().toUpperCase() === String(toolId).toUpperCase()) card = c;
      });
    }
    if (!card) return;

    var badge = card.querySelector(".badge");
    var btnBorrow = card.querySelector(".btn-borrow");
    var btnReturn = card.querySelector(".btn-return");
    var note = card.querySelector(".borrowed-note");

    if (action === "BORROW") {
      if (isConsumable(toolId)) {
        // After dispense → Empty / Needs Restock + Restock button
        setConsumableNeedsRestockUI(card, toolId);
      } else {
        if (badge) {
          badge.className = "badge inuse";
          badge.textContent = "INUSE";
          badge.style.background = "";
          badge.style.color = "";
        }
        if (btnBorrow) btnBorrow.remove();
        if (btnReturn) btnReturn.remove();
        if (note) note.remove();
        var b = document.createElement("button");
        b.type = "button";
        b.className = "btn-return";
        b.style.cssText = "background:#ef4444;color:#fff;width:100%;border:none;border-radius:7px;padding:10px;font-weight:600;cursor:pointer;";
        b.textContent = "RETURN";
        var uid = cleanRfid(cardUID || pendingOwnerCard || "");
        b.setAttribute("data-borrower-rfid", uid);
        b.onclick = function (e) {
          e.stopPropagation();
          e.preventDefault();
          Kiosk.requestReturn(toolId, uid);
        };
        card.appendChild(b);
      }
    } else if (action === "RETURN") {
      if (isConsumable(toolId)) {
        // Should not happen for consumables; treat as available
        setConsumableAvailableUI(card, toolId);
      } else {
        if (badge) {
          badge.className = "badge available";
          badge.textContent = "AVAILABLE";
          badge.style.background = "";
          badge.style.color = "";
        }
        if (btnReturn) btnReturn.remove();
        if (btnBorrow) btnBorrow.remove();
        if (note) note.remove();
        var meta = card.querySelector(".card-meta");
        if (meta) {
          meta.innerHTML = meta.innerHTML
            .replace(/<br\s*\/?>\s*<span[^>]*>LOGGED:.*?<\/span>/gi, "")
            .replace(/<br\s*\/?>\s*<span[^>]*>With:.*?<\/span>/gi, "");
        }
        var b2 = document.createElement("button");
        b2.type = "button";
        b2.className = "btn-borrow";
        b2.style.cssText = "width:100%;background:#ffcc00;color:#111;border:none;border-radius:7px;padding:10px;font-weight:600;cursor:pointer;";
        b2.textContent = "BORROW TOOL";
        b2.onclick = function (e) {
          e.stopPropagation();
          e.preventDefault();
          Kiosk.requestBorrow(toolId);
        };
        card.appendChild(b2);
      }
    } else if (action === "RESTOCK_REQUESTED") {
      setConsumableRestockRequestedUI(card);
    } else if (action === "RESTOCKED") {
      setConsumableAvailableUI(card, toolId);
    }
    unlockAllButtons();
  }

  async function postTransaction(toolId, action, cardUID, userName) {
    try {
      var res = await fetch("/api/kiosk/log-transaction", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          cardUID: cleanRfid(cardUID) || "",
          userName: userName || "",
          actionType: action,
          toolId: toolId
        })
      });
      var data = await res.json().catch(function () { return {}; });
      if (res.ok && data.ok) {
        setStatus((data.message || "OK") + " — ESP32 still connected", true);
        var uid = cleanRfid(cardUID);
        if (action === "BORROW" && uid) pendingOwnerCard = uid;
        updateCardAfterTx(toolId, action, uid);
        pendingAction = null;
        if (action === "RETURN") pendingOwnerCard = null;
        selectedToolId = null;
        clearArmTimeout();
        return true;
      }
      var err = data.error || ("Failed (" + res.status + ")");
      setStatus(err, false);
      alert(err);
      unlockAllButtons();
      return false;
    } catch (e) {
      console.error(e);
      setStatus("Network error saving transaction (serial still open)", false);
      unlockAllButtons();
      return false;
    }
  }

  async function getToolOwnerCard(toolId) {
    try {
      var res = await fetch("/api/kiosk/tool-owner?toolId=" + encodeURIComponent(toolId), {
        credentials: "same-origin"
      });
      if (!res.ok) return "";
      var data = await res.json();
      return cleanRfid(data.borrowedCardUid || "");
    } catch (e) {
      return "";
    }
  }

  function handleLine(message) {
    lastSerialActivity = Date.now();
    var upper = (message || "").toUpperCase();

    // Debug lines → admin console only
    if (typeof isDebugLine === "function" && isDebugLine(message)) {
      console.log("[SERIAL RX][DEBUG]", message);
      if (typeof appendConsole === "function") appendConsole("RX", message);
      return;
    }
    if (typeof appendConsole === "function") appendConsole("RX", message);


    console.log("[SERIAL RX]", message);

    // Heartbeat reply — never blocked by alarm flags
    if (upper === "PONG" || upper.indexOf("PONG") === 0) {
      setStatus("ESP32 connected (heartbeat OK)", true);
      setConnBanner("", false);
      return;


    // Maintenance mode (zero-alarm restock)
    if (upper.startsWith("STATE:MAINTENANCE") || upper === "STATE:MAINTENANCE") {
      if (typeof setSystemState === "function") setSystemState("MAINTENANCE");
      var mb = document.getElementById("maint-badge");
      if (mb) mb.style.display = "inline-block";
      setStatus("Maintenance Mode Active", true);
      return;
    }
    if (upper.indexOf("[MAINT LIVE]") >= 0 || upper.indexOf("MAINT LIVE") >= 0) {
      var mb2 = document.getElementById("maint-badge");
      if (mb2) mb2.style.display = "inline-block";
      if (typeof setSystemState === "function") setSystemState("MAINTENANCE");
      setStatus(message, true);
      return;
    }
    if (upper.startsWith("STATE:IDLE") || upper === "STATUS:READY") {
      var mb3 = document.getElementById("maint-badge");
      if (mb3) mb3.style.display = "none";
    }
    }


    // ===== STATE / SYNC handshake =====
    if (upper === "STATE:IDLE" || upper.startsWith("STATE:IDLE")) {
      resetToIdle("STATE:IDLE");
      return;
    }
    if (upper.startsWith("STATE:ARMED_BORROW:") || upper.startsWith("STATUS:ARMED_BORROW:")) {
      var abTool = toolIdFromSlotOrCode(message.split(":")[2] || "");
      selectedToolId = abTool || selectedToolId;
      pendingAction = "BORROW";
      if (typeof setSystemState === "function") setSystemState("ARMED: BORROW");
      if (typeof startArmCountdown === "function") startArmCountdown(Math.floor(ARM_TIMEOUT_MS / 1000));
      setStatus("Armed borrow " + (abTool || "") + " — present RFID", true);
      return;
    }
    if (upper.startsWith("STATE:ARMED_RETURN:") || upper.startsWith("STATUS:ARMED_RETURN:")) {
      var arTool = toolIdFromSlotOrCode(message.split(":")[2] || "");
      selectedToolId = arTool || selectedToolId;
      pendingAction = "RETURN";
      if (typeof setSystemState === "function") setSystemState("ARMED: RETURN");
      if (typeof startArmCountdown === "function") startArmCountdown(Math.floor(ARM_TIMEOUT_MS / 1000));
      setStatus("Armed return " + (arTool || "") + " — present borrower RFID", true);
      return;
    }
    if (upper.startsWith("STATE:WAITING_RETURN:")) {
      var wrTool = toolIdFromSlotOrCode(message.split(":")[2] || "");
      selectedToolId = wrTool || selectedToolId;
      pendingAction = "RETURN";
      if (typeof showWaitingReturn === "function") showWaitingReturn(wrTool);
      setStatus("Main door open — place tool in slot (" + (wrTool || "") + ")", true);
      return;
    }
    if (upper.startsWith("STATE:ALARM") || upper === "STATE:ALARM") {
      if (typeof setSystemState === "function") setSystemState("SECURITY ALARM");
      return;
    }

    // SYNC:RESTOCK:TD-001 — IGNORE. DB is source of truth for TD-001 stock.
    // Only TX_SUCCESS:BORROW:TD-001 may set needsrestock. ESP32 flash must not flip UI/DB.
    if (upper.startsWith("SYNC:RESTOCK:")) {
      console.log("[SYNC] ignored SYNC:RESTOCK (DB is source of truth for TD-001)");
      setStatus("SYNC:RESTOCK ignored — using DB state for Slot 1", true);
      return;
    }

    // TX_SUCCESS:RESTOCK:TD-001 — physical restock door sequence done; clear DB flag
    if (upper.startsWith("TX_SUCCESS:RESTOCK") || upper.indexOf("TX_SUCCESS:RESTOCK:") >= 0) {
      setStatus("Hardware restock open complete for TD-001", true);
      try {
        fetch("/api/kiosk/hardware-restock-done", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: "{}"
        }).catch(function () {});
      } catch (e) {}
      try { updateCardAfterTx("TD-001", "RESTOCKED", ""); } catch (e) {}
      return;
    }

    // SYNC:BORROWED:<TOOL_ID>:<UID> — ignore for consumables (DB only); apply for returnable tools
    if (upper.startsWith("SYNC:BORROWED:")) {
      var sp = message.split(":");
      var stId = toolIdFromSlotOrCode(sp[2] || "");
      var stUid = cleanRfid(sp[3] || "");
      if (stId && !isConsumable(stId)) {
        markBorrowed(stId, stUid);
        try { updateCardAfterTx(stId, "BORROW", stUid); } catch (e) {}
      }
      return;
    }
    // SYNC:AVAILABLE:<TOOL_ID>
    if (upper.startsWith("SYNC:AVAILABLE:")) {
      var sa = message.split(":");
      var saId = toolIdFromSlotOrCode(sa[2] || "");
      // Never let ESP32 SYNC:AVAILABLE overwrite TD-001 consumable restock state
      if (saId && !isConsumable(saId)) {
        markAvailable(saId);
        try { updateCardAfterTx(saId, "RETURN", ""); } catch (e) {}
      }
      return;
    }


    // Consumable (Slot 1) dispensed → NeedsRestock (not available, not inuse)
    if (upper.startsWith("SYNC:CONSUMABLE:") || upper.startsWith("STATUS:CONSUMABLE_DISPENSED:")) {
      var cParts = message.split(":");
      var cTool = toolIdFromSlotOrCode(cParts[2] || "TD-001");
      var cUid = cleanRfid(cParts[3] || "");
      selectedToolId = cTool;
      pendingAction = "BORROW";
      postTransaction(cTool, "BORROW", cUid, "");
      setStatus("Consumable dispensed " + cTool + " — needs restock", true);
      if (typeof setSystemState === "function") setSystemState("LOCKED / IDLE");
      return;
    }
    if (upper.startsWith("ERROR:CONSUMABLE_NO_RETURN")) {
      if (typeof hideArmBanner === "function") hideArmBanner();
      pendingAction = null;
      isTransactionBusy = false;
      unlockAllButtons();
      setStatus("Consumables are one-time-use — no return needed", true);
      if (typeof setSystemState === "function") setSystemState("LOCKED / IDLE");
      try {
        if (window.GrabLogNotify) GrabLogNotify("Consumable", "Slot 1 is one-time-use only — no return needed.");
        else alert("Slot 1 (Consumables) is one-time-use only — no return needed.");
      } catch (e) { alert("Slot 1 (Consumables) is one-time-use only — no return needed."); }
      return;
    }


    // Return weight mismatch / recovery
    if (upper.startsWith("STATUS:RETURN_MISMATCH:")) {
      // STATUS:RETURN_MISMATCH:<TOOL_ID>:<EXPECTED_G>:<LIVE_G>
      var rm = message.split(":");
      var rmTool = toolIdFromSlotOrCode(rm[2] || "");
      var expG = rm[3] || "?";
      var liveG = rm[4] || "?";
      if (typeof showReturnMismatchBanner === "function") showReturnMismatchBanner(rmTool, expG, liveG);
      if (typeof logSecurityAlert === "function") {
        logSecurityAlert("RETURN_WEIGHT_MISMATCH", rmTool, {
          rawMessage: message,
          description: "Weight mismatch (Got " + liveG + "g, expected " + expG + "g ±25g). Door held open — swap with the registered tool."
        });
      }
      setStatus("Return weight mismatch on " + rmTool, false);
      return;
    }
    if (upper.startsWith("STATUS:RETURN_MISMATCH_CLEARED:")) {
      var rmcTool = toolIdFromSlotOrCode(message.split(":")[2] || "");
      if (typeof showWaitingReturn === "function") showWaitingReturn(rmcTool);
      // Clear mismatch UI alert state
      try {
        var banClear = document.getElementById("arm-banner");
        // keep waiting-return banner via showWaitingReturn; mismatch colors reset there
      } catch (e) {}
      // Resolve RETURN_WEIGHT alert in DB
      try {
        fetch("/api/alerts/resolve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ alertKey: "RETURN_WEIGHT:" + (rmcTool || "").toUpperCase() })
        }).catch(function () {});
      } catch (e) {}
      setStatus("Return mismatch cleared — place registered tool", true);
      return;
    }
    if (upper.startsWith("STATUS:VERIFYING_RETURN:")) {
      var vr = message.split(":");
      var vrTool = toolIdFromSlotOrCode(vr[2] || "");
      var vrLive = vr[3] || "?";
      if (typeof showVerifyingReturn === "function") showVerifyingReturn(vrTool, vrLive);
      setStatus("Verifying return weight " + vrLive + "g…", true);
      return;
    }


    // Alarm cleared from hardware or web — full idle reset BEFORE any other guards
    if (
      upper.indexOf("STATUS:ALARM_CLEARED_BY_MICROSWITCH") >= 0 ||
      upper.indexOf("STATUS:ALARM_CLEARED_BY_WEB") >= 0 ||
      upper === "STATUS:ALARM_CLEARED" ||
      upper === "STATUS:IDLE" ||
      upper.indexOf("STATUS:RESET") >= 0
    ) {
      console.log("[KIOSK] alarm cleared message received");
      resetToIdle(message);
      // Mark active alerts resolved in DB
      try {
        fetch("/api/alerts/resolve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({})
        }).catch(function () {});
      } catch (e) {}
      return;
    }


    // Door countdown & motion
    if (upper.startsWith("STATUS:DOOR_COUNTDOWN:OPEN:")) {
      var nOpen = message.split(":").pop();
      if (typeof showDoorCountdown === "function") showDoorCountdown("OPEN", nOpen);
      return;
    }
    if (upper.startsWith("STATUS:DOOR_COUNTDOWN:CLOSE:")) {
      var nClose = message.split(":").pop();
      if (typeof showDoorCountdown === "function") showDoorCountdown("CLOSE", nClose);
      return;
    }
    if (upper.indexOf("STATUS:DOOR_OPENED") >= 0) {
      if (typeof hideDoorCountdown === "function") hideDoorCountdown();
      setStatus("Main door opened", true);
      return;
    }
    if (upper.indexOf("STATUS:DOOR_SECURED") >= 0) {
      if (typeof hideDoorCountdown === "function") hideDoorCountdown();
      setStatus("Main door secured", true);
      if (typeof setSystemState === "function") setSystemState("LOCKED / IDLE");
      return;
    }
    if (upper.startsWith("STATUS:ARMED_BORROW:")) {
      if (typeof setSystemState === "function") setSystemState("ARMED: BORROW");
      setStatus(message, true);
      return;
    }
    if (upper.startsWith("STATUS:ARMED_RETURN:")) {
      if (typeof setSystemState === "function") setSystemState("ARMED: RETURN");
      setStatus(message, true);
      return;
    }
    if (upper.indexOf("STATUS:ARM_TIMEOUT") >= 0 || upper.indexOf("STATUS:RETURN_TIMEOUT") >= 0) {
      setStatus("Timeout — re-arm to try again", false);
      pendingAction = null;
      isTransactionBusy = false;
      if (typeof hideArmBanner === "function") hideArmBanner();
      if (typeof setSystemState === "function") setSystemState("LOCKED / IDLE");
      unlockAllButtons();
      return;
    }
    if (upper === "STATUS:READY") {
      resetToIdle(message);
      return;
    }
    if (upper.startsWith("WARN:SCAN_IGNORED_IN_IDLE:")) {
      setStatus("Scan ignored — arm Borrow/Return first", false);
      return;
    }
    if (upper.startsWith("ERROR:UNAUTHORIZED_RETURN:")) {
      setStatus("Unauthorized return", false);
      alert("Access denied.\nOnly the original borrower can return this tool.");
      isTransactionBusy = false;
      if (typeof hideArmBanner === "function") hideArmBanner();
      unlockAllButtons();
      return;
    }
    if (upper.startsWith("ERROR:SYSTEM_IN_ALARM")) {
      setStatus("System in alarm — clear first", false);
      return;
    }
    if (upper.indexOf("ALERT:WEIGHT_MISMATCH") >= 0 || upper.indexOf("ALERT:RETURN_WEIGHT_MISMATCH") >= 0) {
      var _wmIsReturn = upper.indexOf("RETURN_WEIGHT") >= 0;
      var _wmTool = (message.match(/TD-\d+/i) || ["TD-001"])[0].toUpperCase();
      if (!_wmIsReturn && isBorrowed(_wmTool)) {
        console.log("[GUARD] Ignoring WEIGHT_MISMATCH for borrowed tool", _wmTool);
        return;
      }
      var mid = message.match(/TD-\d+/i);
      var toolMid = mid ? mid[0].toUpperCase() : "TD-001";
      var isReturn = upper.indexOf("RETURN_WEIGHT") >= 0;
      showBreach(isReturn ? "RETURN_WEIGHT_MISMATCH" : "WEIGHT_MISMATCH", toolMid, message);
      return;
    }
    if (upper.startsWith("ALERT:THEFT:MAIN_DOOR") || upper.startsWith("ALERT:MAIN_DOOR_OPEN")) {
      showBreach("DOOR", null);
      return;
    }


    // Theft / door breach protocol
    if (upper.startsWith("ALERT:THEFT:") && upper.indexOf("MAIN_DOOR") < 0) {
      var _theftId = toolIdFromSlotOrCode(message.split(":")[2] || "");
      if (isBorrowed(_theftId)) {
        console.log("[GUARD] Ignoring THEFT for borrowed tool", _theftId);
        return;
      }
      var tid = toolIdFromSlotOrCode(message.split(":")[2] || "");
      showBreach("THEFT", tid || "TD-001");
      setStatus("SECURITY BREACH " + (tid || ""), false);
      return;
    }
    if (
      upper.startsWith("ALERT:DOOR_BREACH") ||
      upper.startsWith("ALERT:MAIN_DOOR_OPEN") ||
      upper.indexOf("ALERT:DOOR") >= 0
    ) {
      showBreach("DOOR", null);
      setStatus("MAIN DOOR BREACH", false);
      return;
    }

    // RFID_SCANNED:<UID> — always normalize; never swallowed by stale isAlarmActive
    // (After CLEAR_ALARM, isAlarmActive is false; during alarm we still log the UID)
    if (upper.startsWith("RFID_SCANNED:") || upper.startsWith("RFID:")) {
      var rawUid = message.split(":").slice(1).join(":");
      var uid = cleanRfid(rawUid);
      console.log("[SERIAL RX] RFID_SCANNED normalized:", uid, "alarmActive=", isAlarmActive, "pending=", pendingAction);
      if (!uid) return;

      // Debounce same card only within 800ms (reset clears lastScannedUid)
      var nowScan = Date.now();
      if (uid === lastScannedUid && nowScan - lastScanTimestamp < 800) {
        console.log("[SERIAL RX] duplicate RFID ignored (debounce)");
        return;
      }
      lastScannedUid = uid;
      lastScanTimestamp = nowScan;

      if (isAlarmActive) {
        // Still acknowledge in console/status; do not block future post-reset scans
        setStatus("RFID " + uid + " (clear alarm first to arm)", false);
        return;
      }

      // If armed, keep waiting for TX_SUCCESS; status shows the tap was seen
      if (pendingAction) {
        setStatus("RFID " + uid + " seen — waiting for hardware TX_SUCCESS…", true);
      } else {
        setStatus("RFID " + uid + " — click Borrow/Return first", true);
      }
      return;
    }

    setStatus("ESP32: " + message, true);

    if (upper.indexOf("DENIED_WRONG_BORROWER") >= 0) {
      setStatus("Access denied — wrong RFID", false);
      alert("Access denied.\nOnly the person who borrowed this tool can return it.");
      clearArmTimeout();
      isTransactionBusy = false;
      unlockAllButtons();
      return;
    }
    if (upper.indexOf("DENIED_UNREGISTERED") >= 0) {
      setStatus("Access denied — unregistered RFID", false);
      alert("Access denied. Unregistered RFID.");
      clearArmTimeout();
      isTransactionBusy = false;
      unlockAllButtons();
      return;
    }
    if (upper.indexOf("DENIED_LOCKED") >= 0) {
      setStatus("Access denied — locked", false);
      alert("Access denied. Locker locked.");
      clearArmTimeout();
      isTransactionBusy = false;
      unlockAllButtons();
      return;
    }
    if (upper.startsWith("TX_DENIED")) {
      setStatus("Access denied", false);
      alert("Access denied.\n" + message);
      clearArmTimeout();
      isTransactionBusy = false;
      unlockAllButtons();
      return;
    }

    if (!upper.startsWith("TX_SUCCESS:")) return;

    // Deduplicate back-to-back identical TX_SUCCESS within 2s
    var now = Date.now();
    if (message === lastTxKey && now - lastTxAt < 2000) {
      console.log("[SERIAL RX] Ignoring duplicate TX_SUCCESS");
      return;
    }
    lastTxKey = message;
    lastTxAt = now;
    isTransactionBusy = false;

    // Formats:
    // TX_SUCCESS:RETURN:TD-001:6A5E8CA5
    // TX_SUCCESS:RETURN:1:6A5E8CA5
    // TX_SUCCESS:BORROW:TD-002:EEC36F9E
    // TX_SUCCESS:RETURN:6A5E8CA5
    var parts = message.split(":");
    var action = (pendingAction || "").toUpperCase();
    var cardUID = "";
    var toolFromMsg = "";

    if (parts.length >= 4) {
      var a = (parts[1] || "").toUpperCase();
      if (a === "BORROW" || a === "RETURN") action = a;
      toolFromMsg = toolIdFromSlotOrCode(parts[2] || "");
      cardUID = cleanRfid(parts[3] || "");
    } else if (parts.length >= 3) {
      var mid = (parts[1] || "").toUpperCase();
      if (mid === "BORROW" || mid === "RETURN") {
        action = mid;
        var p2 = parts[2] || "";
        if (/^TD-/i.test(p2) || /^[123]$/.test(p2.trim())) {
          toolFromMsg = toolIdFromSlotOrCode(p2);
        } else {
          cardUID = cleanRfid(p2);
        }
      } else {
        toolFromMsg = toolIdFromSlotOrCode(parts[1] || "");
        cardUID = cleanRfid(parts[2] || "");
      }
    } else if (parts.length >= 2) {
      cardUID = cleanRfid(parts[1] || "");
    }

    if (action !== "BORROW" && action !== "RETURN") {
      setStatus("Unknown TX action: " + message, false);
      return;
    }

    var toolId = selectedToolId;
    if (toolFromMsg && /^TD-\d+/i.test(toolFromMsg)) toolId = toolFromMsg.toUpperCase();
    if (!toolId) {
      setStatus("Click Borrow/Return on a tool first, then scan", false);
      return;
    }

    if (action === "BORROW" && cardUID) {
      pendingOwnerCard = cardUID;
      if (!isConsumable(toolId)) markBorrowed(toolId, cardUID);
      else markAvailable(toolId);
    }
    if (action === "RETURN") markAvailable(toolId);
    clearArmTimeout();
    // AJAX only — never form POST / page reload (preserves Web Serial)
    postTransaction(toolId, action, cardUID, "");
  }

  async function listen() {
    if (listening) return;
    listening = true;
    while (listening && reader) {
      var result;
      try {
        result = await reader.read();
      } catch (e) {
        console.warn("Serial read error (non-fatal):", e);
        setStatus("Serial read glitch — reconnecting…", false);
        listening = false;
        scheduleReconnect();
        break;
      }
      if (result.done) {
        setStatus("ESP32 disconnected — reconnecting…", false);
        listening = false;
        scheduleReconnect();
        break;
      }
      if (!result.value) continue;
      lastSerialActivity = Date.now();
      // Line-buffered parser: append chunks, only process complete lines ending in \n
      rxBuffer += result.value;
      var idx;
      while ((idx = rxBuffer.indexOf("\n")) >= 0) {
        var rawLine = rxBuffer.slice(0, idx);
        rxBuffer = rxBuffer.slice(idx + 1);
        // Trim CR and whitespace before matching TX_SUCCESS / SYNC / STATE / STATUS / ALERT
        var line = rawLine.replace(/\r/g, "").trim();
        if (!line) continue;
        try { handleLine(line); } catch (he) { console.warn("handleLine error:", he); }
      }
      // Incomplete trailing data stays in rxBuffer for the next read
    }
  }

  function startHeartbeat() {
    stopHeartbeat();
    lastSerialActivity = Date.now();
    heartbeatTimer = setInterval(async function () {
      if (!isConnected()) return;
      // silent drop detection
      if (Date.now() - lastSerialActivity > HEARTBEAT_MS * 3) {
        setStatus("No serial activity — possible disconnect", false);
        setConnBanner("KIOSK DISCONNECTED — attempting reconnect…", true);
        scheduleReconnect();
        return;
      }
      try {
        await sendSerialCommand("PING\n");
      } catch (e) {
        console.warn("Heartbeat failed:", e);
        scheduleReconnect();
      }
    }, HEARTBEAT_MS);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  async function tryOpenPort(p) {
    clearConnection();
    port = p;
    await port.open({ baudRate: 115200 });
    var textDecoder = new TextDecoderStream();
    port.readable.pipeTo(textDecoder.writable).catch(function () {});
    reader = textDecoder.readable.getReader();
    var textEncoder = new TextEncoderStream();
    textEncoder.readable.pipeTo(port.writable).catch(function () {});
    writer = textEncoder.writable.getWriter();
    lastSerialActivity = Date.now();
    setStatus("ESP32 connected @ 115200", true);
    if (typeof setSerialBadge === "function") setSerialBadge(true);
    if (typeof setSystemState === "function") setSystemState("LOCKED / IDLE");
    setConnBanner("", false);
    startHeartbeat();
    listen();
    // Handshake: request ESP32 state, then apply DB as source of truth for TD-001
    setTimeout(function () {
      sendSerialCommand("SYNC\n").then(function () {
        setStatus("SYNC sent — reconciling from DB…", true);
        return fetch("/api/kiosk/status", { credentials: "same-origin" });
      }).then(function (r) {
        return r && r.ok ? r.json() : null;
      }).then(function (data) {
        if (!data || !Array.isArray(data.tools)) return data;
        data.tools.forEach(function (t) {
          var st = (t.status || "").toLowerCase();
          if (isConsumable(t.id)) {
            // DB is source of truth — never use ESP32 SYNC:RESTOCK
            if (st === "needsrestock") updateCardAfterTx(t.id, "BORROW", "");
            else if (st === "restockrequested") updateCardAfterTx(t.id, "RESTOCK_REQUESTED", "");
            else if (st === "available") updateCardAfterTx(t.id, "RESTOCKED", "");
            markAvailable(t.id); // consumables never sit in borrowedTools
          } else if (st === "inuse" || st === "overdue" || st === "borrowed") {
            markBorrowed(t.id, t.borrowedCardUid || "");
            if (!pendingAction) updateCardAfterTx(t.id, "BORROW", t.borrowedCardUid || "");
          } else {
            markAvailable(t.id);
            if (!pendingAction) updateCardAfterTx(t.id, "RETURN", "");
          }
        });
        console.log("[SYNC] hydrated from DB", borrowedTools);
        // Alert Desk set Available + NeedsHardwareRestockOpen → open trapdoor now
        if (data.needsHardwareRestockOpen) {
          console.log("[RESTOCK] NeedsHardwareRestockOpen — sending RESTOCK\\n");
          setStatus("Opening Slot 1 for physical restock…", true);
          return sendSerialCommand("RESTOCK\n");
        }
        return null;
      }).catch(function (e) {
        console.warn("Post-connect reconcile failed:", e);
      });
    }, 300);
  }

  function scheduleReconnect() {
    if (reconnecting) return;
    reconnecting = true;
    clearConnection();
    setConnBanner("KIOSK DISCONNECTED — attempting reconnect…", true);
    setTimeout(async function () {
      try {
        if (!("serial" in navigator)) return;
        var ports = await navigator.serial.getPorts();
        if (ports && ports.length > 0) {
          await tryOpenPort(ports[0]);
          setStatus("ESP32 auto-reconnected", true);
          setConnBanner("KIOSK RECONNECTED", false);
          setTimeout(function () { setConnBanner("", false); }, 2500);
        } else {
          setStatus("Kiosk disconnected — click Connect Kiosk", false);
        }
      } catch (e) {
        console.warn("Auto-reconnect failed:", e);
        setStatus("Reconnect failed — click Connect Kiosk", false);
      } finally {
        reconnecting = false;
      }
    }, 1200);
  }

  // USB unplug / browser disconnect + connect events
  if ("serial" in navigator) {
    try {
      navigator.serial.addEventListener("disconnect", function () {
        setStatus("KIOSK DISCONNECTED", false);
        setConnBanner("KIOSK DISCONNECTED — USB removed or port lost", true);
        clearConnection();
        scheduleReconnect();
      });
      navigator.serial.addEventListener("connect", function () {
        // Brief USB re-plug: try auto-recover
        if (!isConnected()) scheduleReconnect();
      });
    } catch (e) {}
  }

  function isInventoryPage() {
    // Only Inventory has the kiosk cards grid — never patch Registry/other pages
    if (!document.querySelector(".cards [data-tool-id], .card[data-tool-id]")) return false;
    var path = (window.location.pathname || "").toLowerCase();
    if (path.indexOf("/registry") >= 0) return false;
    if (path.indexOf("/alerts") >= 0) return false;
    if (path.indexOf("/logs") >= 0) return false;
    if (path.indexOf("/operators") >= 0) return false;
    // Inventory is /Inventory or root content with kiosk-bar
    return !!document.getElementById("kiosk-bar") || path.indexOf("/inventory") >= 0;
  }

  function stopStatusPoll() {
    if (statusPollTimer) {
      clearInterval(statusPollTimer);
      statusPollTimer = null;
    }
    if (statusPollAbort) {
      try { statusPollAbort.abort(); } catch (e) {}
      statusPollAbort = null;
    }
  }

  // Lightweight status poll — Inventory page only; abort late responses after navigation
  function startStatusPoll() {
    if (!isInventoryPage()) {
      stopStatusPoll();
      return;
    }
    if (statusPollTimer) return;
    statusPollTimer = setInterval(async function () {
      if (!isInventoryPage()) {
        stopStatusPoll();
        return;
      }
      if (statusPollAbort) {
        try { statusPollAbort.abort(); } catch (e) {}
      }
      statusPollAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
      try {
        var opts = { credentials: "same-origin" };
        if (statusPollAbort) opts.signal = statusPollAbort.signal;
        var res = await fetch("/api/kiosk/status", opts);
        if (!res.ok) return;
        // Late response guard: user may have left Inventory
        if (!isInventoryPage()) return;
        var data = await res.json();
        if (!isInventoryPage()) return;
        if (!data || !Array.isArray(data.tools)) return;
        data.tools.forEach(function (t) {
          if (!isInventoryPage()) return;
          var card = document.querySelector('.cards [data-tool-id="' + t.id + '"], .card[data-tool-id="' + t.id + '"]');
          if (!card) return;
          // Never touch nodes outside inventory cards container
          if (!card.closest || (!card.closest(".cards") && !card.classList.contains("card"))) return;
          var badge = card.querySelector(".badge");
          if (!badge || badge.textContent === "BREACHED") return;
          var st = (t.status || "").toLowerCase();
          var label = (badge.textContent || "").toUpperCase();
          if (pendingAction) return;

          if (isConsumable(t.id)) {
            if (st === "needsrestock" && label.indexOf("NEEDS RESTOCK") < 0) {
              updateCardAfterTx(t.id, "BORROW", "");
            } else if (st === "restockrequested" && label.indexOf("PENDING ADMIN") < 0) {
              updateCardAfterTx(t.id, "RESTOCK_REQUESTED", "");
            } else if (st === "available" && label !== "AVAILABLE") {
              updateCardAfterTx(t.id, "RESTOCKED", "");
            }
            return;
          }

          if (st === "available" && label !== "AVAILABLE") {
            updateCardAfterTx(t.id, "RETURN", "");
          } else if ((st === "inuse" || st === "overdue") && label === "AVAILABLE") {
            updateCardAfterTx(t.id, "BORROW", t.borrowedCardUid || "");
          }
        });
      } catch (e) {
        if (e && e.name === "AbortError") return;
      }
    }, STATUS_POLL_MS);
  }

  window.Kiosk = {
    setSelectedTool: function (id) {
      selectedToolId = id || null;
      var label = document.getElementById("kiosk-selected-tool");
      if (label) {
        label.textContent = selectedToolId
          ? ("Selected: " + selectedToolId + " → servo " + slotForTool(selectedToolId))
          : "Connect Kiosk, then click Borrow/Return and scan RFID";
      }
    },


    cancelArm: async function () {
      clearArmTimeout();
      if (typeof hideArmBanner === "function") hideArmBanner();
      pendingAction = null;
      pendingOwnerCard = null;
      selectedToolId = null;
      isTransactionBusy = false;
      unlockAllButtons();
      if (typeof setSystemState === "function") setSystemState("LOCKED / IDLE");
      if (isConnected()) {
        try { await sendSerialCommand("CANCEL\n"); await sendSerialCommand("RESET\n"); } catch (e) {}
      }
      setStatus("Arm cancelled", true);
    },

    ping: async function () {
      if (!isConnected()) { alert("Connect Serial first."); return; }
      await sendSerialCommand("PING\n");
      setStatus("PING sent…", true);
    },

    toggleAdmin: function () {
      var d = document.getElementById("admin-drawer");
      if (!d) return;
      d.style.display = (d.style.display === "none" || !d.style.display) ? "block" : "none";
    },


    clearPrefs: async function () {
      if (!confirm("CLEAR_PREFS will erase saved NVS calibration and borrower flags on the ESP32.\\n\\nContinue?")) return;
      if (!isConnected()) { alert("Connect Serial first."); return; }
      await sendSerialCommand("CLEAR_PREFS\\n");
      setStatus("CLEAR_PREFS sent", true);
    },

    sendManualCmd: async function () {
      var inp = document.getElementById("manual-serial-cmd");
      var cmd = inp ? String(inp.value || "").trim() : "";
      if (!cmd) return;
      if (!isConnected()) { alert("Connect Serial first."); return; }
      await sendSerialCommand(cmd.endsWith("\\n") ? cmd : (cmd + "\\n"));
      setStatus("Sent: " + cmd, true);
      if (inp) inp.value = "";
    },

    adminCmd: async function (cmd) {
      if (!isConnected()) { alert("Connect Serial first."); return; }
      await sendSerialCommand(String(cmd) + "\n");
      setStatus("Admin: " + cmd, true);
    },

    saveCal: async function () {
      if (!isConnected()) { alert("Connect Serial first."); return; }
      var c1 = (document.getElementById("cal1") || {}).value || "";
      var c2 = (document.getElementById("cal2") || {}).value || "";
      var c3 = (document.getElementById("cal3") || {}).value || "";
      if (c1) await sendSerialCommand("cal1=" + c1.trim() + "\n");
      if (c2) await sendSerialCommand("cal2=" + c2.trim() + "\n");
      if (c3) await sendSerialCommand("cal3=" + c3.trim() + "\n");
      setStatus("Calibration commands sent", true);
    },

    clearAlarm: async function () {
      // Always reset frontend state first so UI is idle even if serial write is slow
      resetToIdle("clearAlarm-clicked");
      if (!isConnected()) {
        alert("Connect Kiosk first, then use Kill Alarm / RESET.");
        setStatus("Connect Kiosk first", false);
        return false;
      }
      // Send CLEAR_ALARM / RESET over existing writer — do NOT close/reopen port
      var ok = await sendClearAlarm();
      // Keep serial reader alive; only re-assert idle after TX
      resetToIdle(ok ? "clearAlarm-sent" : "clearAlarm-send-failed");
      return ok;
    },

    connect: async function () {
      if (!("serial" in navigator)) {
        alert("Use Chrome or Edge on the PC with the ESP32 USB cable.");
        return;
      }
      try {
        clearConnection();
        var p = await navigator.serial.requestPort();
        await tryOpenPort(p);
        startStatusPoll();
      } catch (err) {
        console.error(err);
        setStatus("Connect failed: " + (err && err.message ? err.message : err), false);
        clearConnection();
      }
    },

    requestBorrow: async function (toolId) {
      if (isAlarmActive || isSystemLocked) {
        alert("Security breach active — reset alarm first.");
        return;
      }
      if (!isConnected()) {
        alert("Connect Kiosk first.");
        return;
      }
      // Fresh arm: clear scan debounce so same card works after reset
      lastScannedUid = "";
      lastScanTimestamp = 0;
      lastTxKey = "";
      lastTxAt = 0;
      selectedToolId = toolId;
      pendingAction = "BORROW";
      pendingOwnerCard = null;
      isTransactionBusy = true;
      window.Kiosk.setSelectedTool(toolId);
      if (typeof lockAllActionButtons === "function") lockAllActionButtons(); else lockButton(toolId);
      var ok = await armEsp("BORROW", toolId, null);
      if (ok) setStatus("Borrow " + toolId + " — scan RFID now (15s)", true);
      else {
        isTransactionBusy = false;
        unlockAllButtons();
      }
    },

    requestReturn: async function (toolId, borrowerRfid) {
      if (isConsumable(toolId)) {
        alert("Slot 1 (Consumables) is one-time-use only — no return needed.");
        setStatus("Consumable — no return", true);
        return;
      }
      if (isAlarmActive || isSystemLocked) {
        alert("Security breach active — reset alarm first.");
        return;
      }
      if (!isConnected()) {
        alert("Connect Kiosk first.");
        return;
      }
      lastScannedUid = "";
      lastScanTimestamp = 0;
      lastTxKey = "";
      lastTxAt = 0;
      selectedToolId = toolId;
      pendingAction = "RETURN";
      window.Kiosk.setSelectedTool(toolId);

      var ownerCard = cleanRfid(borrowerRfid);
      if (!ownerCard) ownerCard = cleanRfid(await getToolOwnerCard(toolId));
      pendingOwnerCard = ownerCard || null;

      if (!ownerCard) {
        alert("Cannot return: no borrower RFID on file for this tool.");
        setStatus("Missing borrower RFID hex", false);
        return;
      }

      isTransactionBusy = true;
      if (typeof lockAllActionButtons === "function") lockAllActionButtons(); else lockButton(toolId);
      var ok = await armEsp("RETURN", toolId, ownerCard);
      if (ok) {
        setStatus("Return " + toolId + " — only card " + ownerCard + " — scan RFID (15s)", true);
      } else {
        isTransactionBusy = false;
        unlockAllButtons();
      }
    },

    /**
     * Kiosk UI: restock is done in Control Registry only (not Alert Desk).
     */
    requestRestock: async function (toolId) {
      alert("Restock Slot 1 (Consumables) from Control Registry (admin).\nAlert Desk is for security incidents only.");
      setStatus("Restock in Control Registry", true);
    },

    /** Send RESTOCK\\n if serial is open (used by Control Registry Restock button). */
    sendRestockCmd: async function () {
      if (!isConnected()) {
        setStatus("Serial offline — stock updated in DB; RESTOCK will send on next kiosk connect", true);
        return false;
      }
      try {
        await sendSerialCommand("RESTOCK\n");
        setStatus("RESTOCK sent to ESP32", true);
        return true;
      } catch (e) {
        setStatus("Failed to send RESTOCK: " + e, false);
        return false;
      }
    }
  };

  // Auto-reconnect to previously authorized ESP32 port on page load
  document.addEventListener("DOMContentLoaded", async function () {
    if (isInventoryPage()) startStatusPoll();
    else stopStatusPoll();
    if (!("serial" in navigator)) return;
    try {
      var ports = await navigator.serial.getPorts();
      if (ports && ports.length > 0) {
        setStatus("Reconnecting to kiosk…", true);
        try {
          await tryOpenPort(ports[0]);
          setStatus("ESP32 auto-connected — SYNC requested", true);
          setConnBanner("KIOSK CONNECTED", false);
          setTimeout(function () { setConnBanner("", false); }, 2000);
        } catch (openErr) {
          console.warn("Auto-connect failed:", openErr);
          setStatus("Previous port found — click Connect Kiosk", true);
        }
      }
    } catch (e) {}
  });

  // Clean serial teardown on page leave (no "Leave site?" dialog).
  // pagehide fires for navigation, tab close, and BFCache; never call preventDefault here.
  window.addEventListener("pagehide", function () {
    stopHeartbeat();
    if (statusPollTimer) {
      clearInterval(statusPollTimer);
      statusPollTimer = null;
    }
    // Release COM port so the next page can auto-reconnect via getPorts()
    try {
      listening = false;
      rxBuffer = "";
      try { if (reader) reader.cancel(); } catch (e) {}
      try { if (writer) writer.close(); } catch (e) {}
      try { if (port) port.close(); } catch (e) {}
      reader = null;
      writer = null;
      port = null;
    } catch (e) {}
  });
})();
