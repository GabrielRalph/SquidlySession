/** Firebase keys under share-content/remote-control/ */
export const RC_STATE_KEY = "state";
/** videoCall.sendData path for all remote-control input. */
export const RC_DATA_PATH = "RC";
export const RC_CURSOR_PATH = "RC.cursor";

export function remoteCursorStyle(data, controlId) {
    if (!controlId || data?.controlId !== controlId) return null;
    switch (data.shape) {
        case "arrow": return "default";
        case "pointer": return "pointer";
        case "text": return "text";
        default: return null;
    }
}

export const CLICK_SLOP_NORM = 0.04;

export function clamp01(v) {
    return Math.min(1, Math.max(0, v));
}

export function buttonName(button) {
    if (button === 1) return "middle";
    if (button === 2) return "right";
    return "left";
}

export function eventModifiers(ev) {
    const mods = [];
    if (ev.shiftKey) mods.push("shift");
    if (ev.ctrlKey) mods.push("ctrl");
    if (ev.altKey) mods.push("alt");
    if (ev.metaKey) mods.push("meta");
    return mods;
}

export function wheelToLines(delta) {
    if (delta === 0) return 0;
    const lines = Math.max(1, Math.round(Math.abs(delta) / 40));
    return delta > 0 ? -lines : lines;
}

/**
 * @param {number} clientX
 * @param {number} clientY
 * @param {DOMRect} rect
 * @return {{nx: number, ny: number} | null}
 */
export function clientToNorm(clientX, clientY, rect) {
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const nx = (clientX - rect.left) / rect.width;
    const ny = (clientY - rect.top) / rect.height;
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return null;
    return { nx, ny };
}

export function parsePipes(value, minParts) {
    if (typeof value !== "string") return null;
    const parts = value.split("|");
    if (parts.length < minParts) return null;
    return parts;
}

function parseModList(raw) {
    if (!raw) return [];
    const allowed = new Set(["shift", "ctrl", "alt", "meta"]);
    const out = [];
    for (const part of String(raw).split("+")) {
        if (allowed.has(part) && !out.includes(part)) out.push(part);
    }
    return out;
}

export function parseKeyPayload(value) {
    const parts = parsePipes(value, 2);
    if (!parts) return null;
    const kind = parts[1];
    if (kind === "kr") return { kind: "kr" };
    if ((kind === "kd" || kind === "ku") && parts.length >= 4) {
        const code = parts[2];
        if (!code) return null;
        return {
            kind,
            code,
            key: parts[3] ?? "",
            modifiers: parseModList(parts[4] ?? ""),
        };
    }
    return null;
}

/**
 * Parse multiplexed move-channel payloads. Coordinates stay normalized.
 * @param {string} value
 * @return {object | null}
 */
export function parseStreamPayload(value) {
    const parts = parsePipes(value, 2);
    if (!parts) return null;
    if (parts.length >= 2 && (parts[1] === "kd" || parts[1] === "ku" || parts[1] === "kr")) {
        return parseKeyPayload(value);
    }
    if (parts.length === 3) {
        const nx = Number(parts[1]);
        const ny = Number(parts[2]);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
        return { kind: "move", nx: clamp01(nx), ny: clamp01(ny) };
    }
    if (parts.length < 4) return null;
    const kind = parts[1];
    const nx = Number(parts[2]);
    const ny = Number(parts[3]);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
    const mapped = { nx: clamp01(nx), ny: clamp01(ny) };
    if (kind === "move" && parts.length === 4) {
        return { kind: "move", ...mapped };
    }
    if ((kind === "click" || kind === "down" || kind === "up") && (parts.length === 5 || parts.length === 6)) {
        const button = parts[4];
        if (button !== "left" && button !== "right" && button !== "middle") return null;
        if (kind === "click") {
            const clicks = parts.length === 6 ? Number(parts[5]) : 1;
            if (!Number.isInteger(clicks) || clicks < 1 || clicks > 3) return null;
            return { kind, button, clicks, ...mapped };
        }
        if (parts.length !== 5) return null;
        return { kind, button, ...mapped };
    }
    if (kind === "scroll" && parts.length === 6) {
        const dx = Number(parts[4]);
        const dy = Number(parts[5]);
        if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
        return { kind: "scroll", dx: Math.round(dx), dy: Math.round(dy), ...mapped };
    }
    return null;
}

export const RC_MOVE_MODES = ["baseline", "limited", "off", "settle"];
const SETTLE_MS = 80;

export class RemoteControlPublisher {
    /**
     * @param {(payload: string) => void} send WebRTC RC payload
     */
    constructor(send, mode = "limited") {
        this.send = send;
        this.moveSeq = 0;
        this.eventSeq = 0;
        this.lastMovePayload = "";
        this.pressed = false;
        this.sentButtonDown = false;
        this.pendingMove = null;
        this.pendingScroll = null;
        this._raf = 0;
        this.setMoveMode(mode);
    }

    setMoveMode(mode) {
        this.cancelSettle();
        this.moveMode = RC_MOVE_MODES.includes(mode) ? mode : "limited";
        this.lastHoverTime = -Infinity;
        if (!this.sentButtonDown) {
            this.pendingMove = null;
            this.lastMovePayload = "";
        }
    }

    nextEventSeq() {
        this.eventSeq += 1;
        return this.eventSeq;
    }

    formatMove(nx, ny) {
        this.moveSeq += 1;
        return `${this.moveSeq}|${nx.toFixed(4)}|${ny.toFixed(4)}`;
    }

    formatTyped(kind, mapped, extra = []) {
        return [this.nextEventSeq(), kind, mapped.nx.toFixed(4), mapped.ny.toFixed(4), ...extra].join("|");
    }

    formatKey(action, code, key, modifiers) {
        if (action === "key.releaseAll") {
            return `${this.nextEventSeq()}|kr`;
        }
        const kind = action === "key.down" ? "kd" : "ku";
        const safeCode = String(code || "").replace(/\|/g, "");
        const safeKey = String(key || "").replace(/\|/g, "");
        const mods = (modifiers || []).join("+");
        return [this.nextEventSeq(), kind, safeCode, safeKey, mods].join("|");
    }

    _ensureTick() {
        if (!this._raf) {
            this._raf = requestAnimationFrame(time => this._tick(time));
        }
    }

    _flushScroll() {
        const scroll = this.pendingScroll;
        this.pendingScroll = null;
        if (!scroll || (!scroll.dx && !scroll.dy)) return;
        this.send(this.formatTyped("scroll", scroll.mapped, [scroll.dx, scroll.dy]));
    }

    emitMove(mapped) {
        if (!mapped) return false;
        if (this.pressed && !this.sentButtonDown) return false;
        const coordsKey = `${mapped.nx.toFixed(4)}|${mapped.ny.toFixed(4)}`;
        if (coordsKey === this.lastMovePayload) return false;
        this.lastMovePayload = coordsKey;
        this.send(this.formatMove(mapped.nx, mapped.ny));
        return true;
    }

    cancelSettle() {
        if (this._settleTimer != null) clearTimeout(this._settleTimer);
        this._settleTimer = null;
    }

    queueMove(mapped) {
        this.cancelSettle();
        // A press becomes either a coordinate-bearing click or an explicit drag.
        if (!this.sentButtonDown && (this.pressed || this.moveMode === "off")) {
            this.pendingMove = null;
            return;
        }
        // Keep hover out of the frame queue so a scroll or drag tick cannot flush it early.
        if (!this.sentButtonDown && this.moveMode === "settle") {
            const { nx, ny } = mapped;
            this._settleTimer = setTimeout(() => {
                this._settleTimer = null;
                this.send(this.formatMove(nx, ny));
            }, SETTLE_MS);
            return;
        }
        this.pendingMove = mapped;
        this._ensureTick();
    }

    _tick(time) {
        this._raf = 0;
        const limited = !this.sentButtonDown && this.moveMode === "limited";
        // Keep one trailing sample even when the pointer stops between ticks.
        if (this.pendingMove && (!limited || time - this.lastHoverTime >= 1000 / 15)) {
            const mapped = this.pendingMove;
            this.pendingMove = null;
            if (this.emitMove(mapped) && limited) this.lastHoverTime = time;
        }
        this._flushScroll();
        if (this.pendingMove) this._ensureTick();
    }

    emitButton(mapped, action, button) {
        this.cancelSettle();
        this.pendingMove = null;
        this.lastMovePayload = "";
        this._flushScroll();
        this.send(this.formatTyped(action, mapped, [button]));
        return true;
    }

    emitClick(mapped, button, clicks = 1) {
        this.cancelSettle();
        this.pendingMove = null;
        this.lastMovePayload = "";
        this._flushScroll();
        this.send(this.formatTyped("click", mapped, [button, clicks]));
        return true;
    }

    emitScroll(mapped, dx, dy) {
        this.cancelSettle();
        if (!this.sentButtonDown) {
            this.pendingMove = null;
            this.lastMovePayload = "";
        }
        if (!this.pendingScroll) {
            this.pendingScroll = { mapped, dx: 0, dy: 0 };
        } else {
            this.pendingScroll.mapped = mapped;
        }
        this.pendingScroll.dx += dx;
        this.pendingScroll.dy += dy;
        this._ensureTick();
        return true;
    }

    emitKey(action, ev) {
        this.send(this.formatKey(action, ev.code, ev.key, eventModifiers(ev)));
        return true;
    }

    emitReleaseAll() {
        this.send(this.formatKey("key.releaseAll"));
    }

    stop() {
        this.cancelSettle();
        if (this._raf) cancelAnimationFrame(this._raf);
        this._raf = 0;
        this.pendingMove = null;
        this.pendingScroll = null;
        this.pressed = false;
        this.sentButtonDown = false;
        this.lastMovePayload = "";
        this.lastHoverTime = -Infinity;
    }
}

/**
 * Map a parsed stream/key event to normalized agent fields.
 * Mouse commands keep nx/ny until {@link toAgentWire} applies display bounds.
 */
export function toAgentCommand(parsed) {
    if (!parsed) return null;
    if (parsed.kind === "move") return { type: "mouse.move", nx: parsed.nx, ny: parsed.ny };
    if (parsed.kind === "click") return { type: "mouse.click", nx: parsed.nx, ny: parsed.ny, button: parsed.button, clicks: parsed.clicks || 1 };
    if (parsed.kind === "down") return { type: "mouse.down", nx: parsed.nx, ny: parsed.ny, button: parsed.button };
    if (parsed.kind === "up") return { type: "mouse.up", nx: parsed.nx, ny: parsed.ny, button: parsed.button };
    if (parsed.kind === "scroll") {
        return { type: "mouse.scroll", nx: parsed.nx, ny: parsed.ny, dx: parsed.dx, dy: parsed.dy };
    }
    if (parsed.kind === "kd") return { type: "key.down", code: parsed.code, key: parsed.key, modifiers: parsed.modifiers };
    if (parsed.kind === "ku") return { type: "key.up", code: parsed.code, key: parsed.key, modifiers: parsed.modifiers };
    if (parsed.kind === "kr") return { type: "key.releaseAll" };
    return null;
}

/**
 * Convert a normalized command to the WebSocket JSON RemoteAgent expects.
 * @param {object} command
 * @param {{x: number, y: number, width: number, height: number}|null} bounds captured surface, not the whole desktop
 */
export function toAgentWire(command, bounds) {
    if (!command) return null;
    if (command.type === "key.down" || command.type === "key.up") {
        return {
            type: command.type,
            code: command.code,
            key: command.key || "",
            modifiers: command.modifiers || [],
        };
    }
    if (command.type === "key.releaseAll") {
        return { type: "key.releaseAll" };
    }
    if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) return null;
    if (typeof command.nx !== "number" || typeof command.ny !== "number") return null;
    const wire = {
        type: command.type,
        x: bounds.x + command.nx * bounds.width,
        y: bounds.y + command.ny * bounds.height,
    };
    if (command.button) wire.button = command.button;
    if (command.type === "mouse.click") wire.clicks = command.clicks || 1;
    if (command.type === "mouse.scroll") {
        wire.dx = command.dx || 0;
        wire.dy = command.dy || 0;
    }
    return wire;
}
