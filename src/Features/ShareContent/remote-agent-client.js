/** Localhost WebSocket client for RemoteAgent (ws://127.0.0.1:8765). */

export const DEFAULT_AGENT_URL = "ws://127.0.0.1:8765";
const RECONNECT_MS = 1500;
const MATCH_REFRESH_MS = 300;

function parseBounds(data) {
  if (!data) return null;
  const x = Number(data.x);
  const y = Number(data.y);
  const width = Number(data.width);
  const height = Number(data.height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

export class RemoteAgentClient {
  /**
   * @param {{url?: string, getSessionInfo?: () => {meeting?: string, browser?: string, tab?: string}, onStatus?: (info: {connected: boolean, bounds: object|null, error?: string|null}) => void}} [opts]
   */
  constructor(opts = {}) {
    this.getSessionInfo = opts.getSessionInfo || (() => ({}));
    this.url = opts.url || DEFAULT_AGENT_URL;
    this.onStatus = opts.onStatus || null;
    this.bounds = null;
    this.statusCode = "checking";
    this._matchReq = null;
    this._surfaceId = null;
    this._resumeToken = null;
    this._resumeContext = null;
    this._windowResume = false;
    this._windowConfirmation = null;
    this._selectionRequested = false;
    this._selectionAttempted = false;
    this._matchTimer = 0;
    this._ws = null;
    this._wanted = false;
    this._reconnectTimer = 0;
    this._connecting = false;
    this._loggedWaiting = false;
    this._pending = [];
    this._presentationAction = null;
    this._resumeRequired = false;
    this._manualPause = false;
    this._operation = null;
    this._operationTimer = 0;
  }

  get connected() {
    return !!this._ws && this._ws.readyState === WebSocket.OPEN;
  }

  get surfaceId() {
    return this._surfaceId;
  }

  connect() {
    this._wanted = true;
    this._open();
  }

  disconnect(reason = "remote_control_disabled") {
    if (this._ws) {
      console.log("remote-agent disconnect requested", {reason, code: 1000});
    }
    this._wanted = false;
    this._finishOperation();
    this._clearReconnect();
    this._clearMatchTimer();
    this._pending = [];
    this._loggedWaiting = false;
    this.bounds = null;
    this.statusCode = "checking";
    this._matchReq = null;
    this._surfaceId = null;
    this._resumeToken = null;
    this._resumeContext = null;
    this._windowResume = false;
    this._windowConfirmation = null;
    this._selectionRequested = false;
    this._selectionAttempted = false;
    this._presentationAction = null;
    this._resumeRequired = false;
    this._manualPause = false;
    const ws = this._ws;
    this._ws = null;
    this._connecting = false;
    if (ws) {
      ws.onopen = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      try {
        ws.close(1000, reason);
      } catch {
        /* ignore */
      }
    }
    this._emitStatus();
  }

  /**
   * Ask the agent to map normalized coords onto the captured window/display.
   * Injection bounds are only set after a successful unique match.
   * @param {{surface?: string|null, width: number, height: number}} info
   */
  matchSurface(info) {
    const width = Number(info?.width);
    const height = Number(info?.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
    const surface = info.surface || "window";
    if (this._matchReq && this._matchReq.surface !== surface) {
      this._surfaceId = null;
    }
    this._matchReq = {
      surface,
      width,
      height,
    };
    this.bounds = null;
    this.statusCode = "checking";
    if (this.connected) this._sendMatch();
    this._startMatchTimer();
    this._emitStatus();
  }

  /**
   * @param {object} command agent JSON (pixel x/y for mouse)
   * @return {boolean}
   */
  send(command) {
    if (!command) return false;
    if (!this.connected) {
      // Never replay stale clicks or key presses after a transport outage.
      return false;
    }
    try {
      this._ws.send(JSON.stringify(command));
      return true;
    } catch {
      return false;
    }
  }

  _identifySession() {
    const info = { type: "session.identify", ...this.getSessionInfo() };
    const context = JSON.stringify([info.meeting || "", info.controlId || "", info.captureId || ""]);
    if (this._resumeContext !== null && this._resumeContext !== context) {
      this._resumeToken = null;
      this._surfaceId = null;
      this._selectionAttempted = false;
    }
    this._resumeContext = context;
    const key = JSON.stringify(info);
    if (key !== this._sessionInfoSent && this.send(info)) this._sessionInfoSent = key;
  }

  _sendMatch() {
    this._identifySession();
    const req = this._matchReq;
    if (!req || this._selectionRequested) return;
    if (req.surface === "window" && this._surfaceId == null) {
      if (!this._selectionAttempted) {
        if (this._resumeToken && this._windowResume) {
          this._selectionRequested = true;
          this._selectionAttempted = true;
          this.statusCode = "reconnecting_window";
          this._emitStatus();
          this._beginOperation("surface.resume");
          this.send({type: "surface.resume", resumeToken: this._resumeToken});
        } else this.selectWindow();
      }
      return;
    }
    this.send({
      type: "surface.match",
      surface: req.surface,
      width: req.width,
      height: req.height,
      foregroundControl: req.surface === "window",
      startPaused: this._resumeRequired,
      ...(this._surfaceId != null ? { id: this._surfaceId } : {}),
    });
  }

  selectWindow() {
    if (!this.connected || this._selectionRequested) return false;
    if (this._windowConfirmation !== true) {
      if (this._windowConfirmation === false) {
        this.statusCode = "agent_update_required";
        this._emitStatus();
      }
      return false;
    }
    this._resumeToken = null;
    this._selectionRequested = true;
    this._selectionAttempted = true;
    this._surfaceId = null;
    this.bounds = null;
    this.statusCode = "window_selection_pending";
    this._emitStatus();
    this._beginOperation("surface.select", 130000);
    return this.send({type: "surface.select"});
  }

  resumeControl() {
    this._manualPause = false;
    if (!this.connected || ["operation_timeout", "agent_update_required"].includes(this.statusCode)) {
      if (this.connected) this._resetTransport("agent_update_retry");
      this.connect();
      return true;
    }
    if (this._presentationAction) {
      this._resetTransport("control_retry");
      this.connect();
      return true;
    }
    if (this._selectionRequested) return true;
    if (["window_selection_required", "window_binding_unavailable", "surface_unmatched"].includes(this.statusCode)) return this.selectWindow();
    if (this._matchReq?.surface === "window" && this._surfaceId == null) return this.selectWindow();
    return this._presentationCommand("surface.activate", "preparing_window");
  }

  pauseControl() {
    this._manualPause = true;
    const sent = this._presentationCommand("surface.pause", "paused_by_sharer");
    if (!sent) {
      this.bounds = null;
      this.statusCode = "paused_by_sharer";
      this._resumeRequired = true;
      this._emitStatus();
    }
    return sent;
  }

  _presentationCommand(type, code) {
    if (!this.connected || this._surfaceId == null || this._matchReq?.surface !== "window") return false;
    if (this._presentationAction) return true;
    this._presentationAction = type;
    this._beginOperation(type);
    if (type === "surface.pause") this._resumeRequired = true;
    this.bounds = null;
    this.statusCode = code;
    this._emitStatus();
    return this.send({ type, surfaceId: this._surfaceId });
  }

  _beginOperation(type, timeout = 15000) {
    this._finishOperation();
    this._operation = type;
    this._operationTimer = setTimeout(() => this._resetTransport(), timeout);
  }

  _finishOperation(type = null) {
    if (type && type !== this._operation) return;
    if (this._operationTimer) clearTimeout(this._operationTimer);
    this._operationTimer = 0;
    this._operation = null;
  }

  _resetTransport(reason = "control_request_timeout") {
    this._finishOperation();
    this._clearMatchTimer();
    this._clearReconnect();
    const ws = this._ws;
    this._ws = null;
    this._wanted = false;
    this._connecting = false;
    this._selectionRequested = false;
    this._selectionAttempted = false;
    this._presentationAction = null;
    this._surfaceId = null;
    this._resumeToken = null;
    this._windowConfirmation = null;
    this._windowResume = false;
    this._pending = [];
    this.bounds = null;
    this.statusCode = reason === "control_request_timeout" ? "operation_timeout" : "checking";
    if (ws) {
      ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
      try { ws.close(1000, reason); } catch { /* transport already closed */ }
    }
    this._emitStatus();
  }

  _queue(command) {
    if (command.type === "mouse.move") {
      const last = this._pending[this._pending.length - 1];
      if (last && last.type === "mouse.move") {
        this._pending[this._pending.length - 1] = command;
        return;
      }
    }
    this._pending.push(command);
    if (this._pending.length > 32) this._pending.shift();
  }

  _flushPending() {
    if (!this.bounds) return;
    const queued = this._pending;
    this._pending = [];
    for (const command of queued) this.send(command);
  }

  _open() {
    if (!this._wanted) return;
    if (this._ws && (this._ws.readyState === WebSocket.OPEN || this._ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (this._connecting) return;
    this._connecting = true;
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      this._connecting = false;
      this._scheduleReconnect(String(err?.message || err));
      return;
    }
    this._ws = ws;
    this._beginOperation("socket.connect");
    ws.onopen = () => {
      if (this._ws !== ws) return;
      this._connecting = false;
      this._loggedWaiting = false;
      this.bounds = null;
      this.statusCode = "checking";
      console.log("%cremote-agent", "color:#3d9a6a", "connected", this.url);
      this._sessionInfoSent = null;
      this._beginOperation("screen.info");
      this._identifySession();
      this._emitStatus();
      if (this._matchReq) this._sendMatch();
      this._startMatchTimer();
    };
    ws.onmessage = (ev) => {
      if (this._ws === ws) this._onMessage(ev.data);
    };
    ws.onerror = () => {
      /* onclose handles retry */
    };
    ws.onclose = (event) => {
      const wasOurs = this._ws === ws;
      if (!wasOurs) return;
      console.warn("remote-agent connection closed", {
        code: event?.code ?? null,
        reason: event?.reason || "",
        wasClean: event?.wasClean ?? null,
        reconnectWanted: this._wanted && event?.code !== 4000,
      });
      if (event?.code === 4000) this._wanted = false;
      this._finishOperation();
      if ([1000, 1001, 4000].includes(event?.code)) this._resumeToken = null;
      this._pending = [];
      this._connecting = false;
      if (wasOurs) this._ws = null;
      this.bounds = null;
      this.statusCode = "agent_offline";
      this._surfaceId = null;
      this._windowConfirmation = null;
      this._windowResume = false;
      this._selectionRequested = false;
      this._selectionAttempted = false;
      this._presentationAction = null;
      this._clearMatchTimer();
      if (!this._wanted) {
        this._emitStatus();
        return;
      }
      this._scheduleReconnect(null);
    };
  }

  _onMessage(raw) {
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (!data) return;
    if (data.type === "screen.info") {
      this._finishOperation("screen.info");
      this._windowResume = data.windowResume === true;
      this._windowConfirmation = data.windowConfirmation === true && data.continuousWindowControl === true;
      if (this._matchReq) this._sendMatch();
      return;
    }
    if (data.type === "surface.resume") {
      this._finishOperation("surface.resume");
      this._selectionRequested = false;
      if (!data.ok) {
        this._resumeToken = null;
        this._selectionAttempted = false;
        this.selectWindow();
        return;
      }
    }
    if ((data.type === "surface.select" || data.type === "surface.resume") && data.ok) {
      this._resumeToken = typeof data.resumeToken === "string" ? data.resumeToken : null;
    }
    if (data.type === "surface.select") {
      if (data.pauseReason === "window_selection_pending") {
        this.statusCode = "window_selection_pending";
        this._emitStatus();
        return;
      }
      this._finishOperation("surface.select");
      this._selectionRequested = false;
    }
    const surfaceReply = ["surface.match", "surface.activate", "surface.pause", "surface.select", "surface.resume"].includes(data.type);
    if (surfaceReply && this._presentationAction && data.type !== this._presentationAction) return;
    if (data.type === this._presentationAction) {
      this._finishOperation(data.type);
      this._presentationAction = null;
    }
    if (!surfaceReply) {
      if (data.pauseReason) {
        this.bounds = null;
        this.statusCode = data.pauseReason;
        this._resumeRequired = true;
        this._emitStatus();
      }
      return;
    }
    if (!data.ok) {
      this.bounds = null;
      this.statusCode = data.pauseReason || "surface_unmatched";
      this._resumeRequired = true;
      console.warn("%cremote-agent", "color:#e07a2f", "surface.match failed", data.error || "");
      this._emitStatus(data.error || "no unique matching surface");
      return;
    }
    if (data.guardedInput !== true || typeof data.controlAllowed !== "boolean") {
      this.bounds = null;
      this.statusCode = "agent_update_required";
      this._emitStatus("RemoteAgent needs an update for safe window control");
      return;
    }
    if (this._matchReq?.surface === "window" && data.foregroundControl !== true) {
      this.bounds = null;
      this.statusCode = "agent_update_required";
      this._emitStatus();
      return;
    }
    const bounds = parseBounds(data);
    if (!bounds) {
      this.bounds = null;
      this.statusCode = "surface_unmatched";
      this._emitStatus("invalid surface.match bounds");
      return;
    }
    if (Number.isInteger(data.id) && data.id > 0) this._surfaceId = data.id;
    const allowed = data.controlAllowed && !this._manualPause;
    this.statusCode = this._manualPause ? "paused_by_sharer"
      : allowed ? "ready" : data.pauseReason || "surface_unmatched";
    this._resumeRequired = !allowed;
    this.bounds = allowed ? bounds : null;
    const label = [data.kind, data.owner, data.name].filter(Boolean).join(" ");
    console.log(
      "%cremote-agent",
      "color:#3d9a6a",
      `surface ${Math.round(bounds.width)}×${Math.round(bounds.height)} @ ${Math.round(bounds.x)},${Math.round(bounds.y)}`,
      label,
    );
    this._emitStatus();
    this._flushPending();
  }

  _scheduleReconnect(error) {
    this.statusCode = "agent_offline";
    this._emitStatus(error);
    if (!this._wanted || this._reconnectTimer) return;
    if (!this._loggedWaiting) {
      this._loggedWaiting = true;
      console.warn("remote-agent waiting for", this.url, "— start RemoteAgent on this Mac");
    }
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = 0;
      this._open();
    }, RECONNECT_MS);
  }

  _clearReconnect() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = 0;
    }
  }

  _startMatchTimer() {
    if (this._matchTimer || !this._wanted || !this._matchReq || !this.connected) return;
    this._matchTimer = setInterval(() => {
      // Keep the last confirmed state while refreshing. Every input is guarded
      // again by the agent immediately before OS injection.
      this._sendMatch();
    }, MATCH_REFRESH_MS);
  }

  _clearMatchTimer() {
    if (this._matchTimer) clearInterval(this._matchTimer);
    this._matchTimer = 0;
  }

  _emitStatus(error = null) {
    if (!(this.onStatus instanceof Function)) return;
    this.onStatus({
      connected: this.connected,
      bounds: this.bounds,
      code: this.statusCode,
      error,
    });
  }
}
