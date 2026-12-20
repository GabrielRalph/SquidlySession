import { SvgPlus } from "../../SvgPlus/4.js";
import { Features } from "../features-interface.js";
import { ShareContentView, MAX_USER_FILES } from "./share-content-view.js";
import { RTCSignaler } from "../../Utilities/WebRTC/rtc-signaler.js";
import {
    RC_DATA_PATH,
    RC_MOVE_MODES,
    RC_CURSOR_PATH,
    remoteCursorStyle,
    RC_STATE_KEY,
    RemoteControlPublisher,
    parseStreamPayload,
    toAgentCommand,
    toAgentWire,
} from "../ShareContent/remote-control-protocol.js";
import { RemoteAgentClient } from "../ShareContent/remote-agent-client.js";
import { RC_STATUS_KEY } from "../ShareContent/remote-control-status.js";
import { ConnectionManager } from "../../Utilities/WebRTC/webrtc.js";
import { DiceWidget } from "./Widgets/Dice/dice-widget.js";

/**
 * @typedef {import("./content-display.js").ContentInfo} ContentInfo
 * @typedef {import("./share-content-view.js").UserFile} UserFile
 */

/**
 * Creates a silent audio track, used so the connection always has an audio
 * sender that the screen share sound can replace.
 * @return {MediaStreamTrack}
 */
function createSilentAudioTrack() {
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    const track = dest.stream.getAudioTracks()[0];
    track._isSilent = true;
    // stop() does not fire "ended", so close the context here
    const stop = track.stop.bind(track);
    track.stop = () => {
        stop();
        if (ctx.state !== "closed") ctx.close();
    };
    return track;
}

/**
 * @param {?Object<string, UserFile>} files the files in the database by id
 * @return {UserFile[]} the valid files, newest first
 */
function toFileList(files) {
    if (typeof files !== "object" || files === null) return [];
    return Object.entries(files)
        .filter(([, f]) => typeof f === "object" && f !== null && typeof f.url === "string")
        .map(([id, f]) => ({...f, id}))
        .sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
}

/** @param {?MediaStream} stream */
function clearEndedEvents(stream) {
    if (stream instanceof MediaStream) {
        stream.getTracks().forEach((track) => track.onended = null);
    }
}

/**
 * Share content feature: share a file (pdf or image) or your screen with the
 * other participant, with a whiteboard on top for annotating.
 *
 * Database (share-content):
 *   content-info       {ContentInfo} what is being shared
 *   content-transform  {{scale, x, y}} the pan/zoom of the content and annotations
 *   rtc                signalling for the screen share stream
 *   whiteboard         the annotations (see WhiteBoardSync)
 *   view-size/{user}   {{x, y}} the size of each user's content area (px)
 *   widgets            {{widget, widgetStates}} the displayed widget and the
 *                      state of every widget (see ShareWidgets)
 *   locked             {boolean} the host disabled the participant's buttons
 *   files/{user}/{id}  {UserFile} the files each user uploaded (at most
 *                      MAX_USER_FILES, uploading another replaces the
 *                      oldest). Stored at content/{user}/{id}.
 */
export default class ShareContent extends Features {
    _isSharing = false;
    _displaySurface = null;
    _rcPublisher = null;
    _rcMoveMode = new URLSearchParams(location.search).get("rcMove") || "limited";
    _changeMoveMode = ({ detail }) => {
        if (!RC_MOVE_MODES.includes(detail)) return;
        this._rcMoveMode = detail;
        this._rcPublisher.setMoveMode(detail);
        this._renderCursor();
        console.info("remote-control move mode", detail);
    };
    _rcState = null;
    _rcStatus = null;
    _rcPublishedStatus = null;
    _rcKeysArmed = false;
    _rcHeldKeys = new Set();
    _rcAgent = null;
    _rcInjectCount = 0;


    /** The local user's uploaded files, newest first.
     * @type {UserFile[]} */
    _files = [];

    constructor(session, sdata){
        super(session, sdata)
        this.contentView = new ShareContentView(this);
        this.contentView.root.events = {
            "remote-control": (e) => e.waitFor(this.toggleRemoteControl()),
            "rc-resume": () => this.resumeRemoteControl(),
            "rc-pause": () => this.pauseRemoteControl(),
            "rc-input": (e) => this._onRemoteInput(e.detail),
            viewchange: (e) => this.sdata.set("content-transform", e.view),
            page: () => this.sdata.set("content-info/page", this.contentView.page),
            close: (e) => e.waitFor(this.close()),
            // the screen / file buttons toggle: they stop the share when
            // a screen / file is shared, otherwise they start one
            screen: (e) => e.waitFor(this.contentView.contentType === "stream" ?
                this.clearContent() : this.shareScreen()),
            clear: (e) => e.waitFor(this.clearContent()),
            // the file button stops a shared file, otherwise it opens the
            // file list, or the file picker straight away if the list is empty
            file: (e) => e.waitFor(this.onFileButton()),
            "add-file": (e) => e.waitFor(this.shareFile()),
            "select-file": (e) => e.waitFor(this.shareUserFile(e.file)),
            // only the host can lock / unlock the participant's buttons
            lock: (e) => {
                if (this.sdata.me === "host") {
                    e.waitFor(this.sdata.set("locked", !this.contentView.tools.locked));
                }
            },
        }
        this.session.toolBar.addMenuItems("share", [
            {
                name: "screen",
                index: 0,
                onSelect: e => e.waitFor(this.shareScreen())
            },
            {
                name: "file",
                index: 90,
                onSelect: e => {
                    if (this._files.length > 0) {
                        this.contentView.fileListOpen = true;
                        e.waitFor(this.session.openWindow("shareContent"));
                    } else if (e.clickMode === "click") {
                        e.waitFor(this.shareFile());
                    }
                }
            },
            {
                name: "whiteboard",
                index: 100,
                onSelect: e => e.waitFor(this.openWhiteboard())
            }
        ]);
    }

    /**
     * Uploads a file to storage, adds it to the user's file list (replacing
     * the oldest file once there are MAX_USER_FILES) and shares it.
     * @param {File} file The file to upload
     * @return {Promise<void>}
     */
    async uploadFile(file) {
        const me = this.sdata.me;

        // Bring up the file loader
        this.contentView.loader.show(400);

        const type = file.type == "application/pdf" ? "pdf" : "image";
        const id = this.sdata.push(`files/${me}`);
        const path = `files/${me}/${id}`;

        let url;
        try {
            // upload file to storage and update progress bar
            url = await this.sdata.uploadFile(file, path, (e) => {
                this.contentView.loader.progress = 0.7 * e.bytesTransferred / e.totalBytes
            });
        } catch (e) {
            console.warn("file upload failed:", e);
            this.contentView.loader.hide();
            return;
        }

        /** @type {UserFile} */
        const record = {name: file.name, type, url, path, size: file.size, time: Date.now()};
        await this.sdata.set(`files/${me}/${id}`, record);

        await this.shareUserFile({id, ...record});
        await this._removeOldFiles();
    }

    /**
     * Removes the oldest of the user's files (database and storage) so that
     * at most MAX_USER_FILES are kept.
     * @return {Promise<void>}
     */
    async _removeOldFiles() {
        const me = this.sdata.me;
        const files = toFileList(await this.sdata.get(`files/${me}`));
        const old = files.slice(MAX_USER_FILES);
        await Promise.all(old.map(async (file) => {
            await this.sdata.set(`files/${me}/${file.id}`, null);
            try {
                await this.sdata.deleteFile(file.path);
            } catch (e) {
                console.warn(`could not delete ${file.path}:`, e);
            }
        }));
    }

    /**
     * Shares one of the user's uploaded files, closing the file list.
     * @param {UserFile} file
     * @return {Promise<void>}
     */
    async shareUserFile(file) {
        if (!file?.url) return;
        this.contentView.fileListOpen = false;

        // stop any screen share, the file replaces it
        this.stopSharing();
        await this.sdata.set("content-transform", null);
        await this.sdata.set("content-info", {
            type: file.type,
            url: file.url,
            page: 1,
        });
    }

    /**
     * The file button: stops the shared file, otherwise toggles the file
     * list, or prompts for a file right away when the user has none.
     * @return {Promise<void>}
     */
    async onFileButton() {
        const view = this.contentView;
        if (["pdf", "image"].includes(view.contentType)) {
            view.fileListOpen = false;
            await this.clearContent();
        } else if (view.fileListOpen) {
            view.fileListOpen = false;
        } else if (this._files.length === 0) {
            await this.shareFile();
        } else {
            view.fileListOpen = true;
        }
    }

    /**
     * Prompts the user to share their screen and sets up the stream for sharing.
     * Audio is requested so the browser's picker offers a "share audio" option,
     * the user chooses there whether to include the sound.
     * @return {Promise<void>}
     */
    async shareScreen(){
        let oldStream = this._shareScreen.stream;

        // share screen media options
        let displayMediaOptions = {
            video: {
                displaySurface: "window",
            },
            audio: true,
            // Source changes go through our picker so control is re-confirmed.
            surfaceSwitching: "exclude",
            selfBrowserSurface: "exclude",
            systemAudio: "include",
        }

        let stream;
        try {
            // prompt user to select a screen/window to share
            stream = await navigator.mediaDevices.getDisplayMedia(displayMediaOptions);
        } catch (err) {
            // user cancelled (NotAllowedError), or the capture could not start
            // e.g. NotReadableError / InvalidStateError (no user gesture)
            console.warn(`share screen failed: ${err.name}: ${err.message}`);
            return;
        }

        // always send an audio track so the connection keeps an audio sender
        // (the user may not have ticked "share audio")
        if (stream.getAudioTracks().length === 0) {
            stream.addTrack(createSilentAudioTrack());
        }

        // when the user stops sharing from the browser UI (the video track
        // ends, the stream stays active while the silent audio track runs)
        stream.getVideoTracks()[0].onended = () => {
            const endedTrack = stream.getVideoTracks()[0];
            const settings = endedTrack.getSettings?.() || {};
            console.warn("remote-control capture track ended", {
                readyState: endedTrack.readyState, muted: endedTrack.muted,
                width: settings.width, height: settings.height,
                displaySurface: settings.displaySurface || null,
            });
            this.endScreenShare("capture_track_ended");
            this.session.openWindow("default");
        }

        // Revoke the previous control session before replacing its capture.
        this.clearRemoteControl("capture_replaced");

        // clear old stream events
        clearEndedEvents(oldStream);

        // set the stream to the connection manager and content view
        this._shareScreen.replaceStream(stream);
        this.contentView.setStream(stream, this.sdata.me);
        this._isSharing = true;
        const track = stream.getVideoTracks()[0];
        let captureSettings = track.getSettings?.() || {};
        this._displaySurface = captureSettings.displaySurface || null;
        track.addEventListener("configurationchange", () => {
            if (this._shareScreen.stream !== stream) return;
            const next = track.getSettings?.() || {};
            const surfaceChanged = !!(captureSettings.displaySurface && next.displaySurface &&
                captureSettings.displaySurface !== next.displaySurface);
            const sourceChanged = !!(captureSettings.deviceId && next.deviceId &&
                captureSettings.deviceId !== next.deviceId);
            console.log("remote-control capture configuration changed", {
                width: next.width ?? null,
                height: next.height ?? null,
                displaySurface: next.displaySurface || null,
                surfaceChanged,
                sourceChanged,
            });
            captureSettings = next;
            if (surfaceChanged || sourceChanged) {
                this.clearRemoteControl("capture_source_changed");
            }
            // Native bounds refresh by the confirmed window ID. Video-size,
            // frame-rate and scaling updates do not revoke that confirmation.
            this._displaySurface = next.displaySurface || this._displaySurface;
        });

        this.sdata.set("content-transform", null);
        this.sdata.set("content-info", {
            type: "stream",
            url: Math.random(),
            page: this.sdata.me,
        });

        await this.session.openWindow("shareContent");
    }

    /**
     * Prompts the user to select a file and uploads it for sharing
     * @return {Promise<void>}
     */
    async shareFile() {
        let input = new SvgPlus("input");
        input.props = {
            type: "file",
            accept: "image/*,application/pdf",
        }

        // resolve when a file is picked or the dialog is cancelled, otherwise
        // the click's promise never settles (a dwell click would block the
        // eye tracking until it times out). Browsers without the "cancel"
        // event fall back to the window regaining focus.
        await new Promise((r) => {
            input.addEventListener("input", r, {once: true});
            input.addEventListener("cancel", r, {once: true});
            window.addEventListener("focus", () => setTimeout(r, 1000), {once: true});
            input.click();
        })

        if (input.files?.length > 0) {
            this.contentView.fileListOpen = false;
            this.uploadFile(input.files[0])
            await this.session.openWindow("shareContent")
        }
    }

    /**
     * Toggle remote control. The non-sharer becomes the controller;
     * the sharer injects events through the local RemoteAgent.
     */
    async toggleRemoteControl(){
        if (this.contentView.contentType !== "stream") return;

        const sharer = this._currentSharer();
        const me = this.sdata.me;
        const state = this._rcState || {};

        if (state.enabled) {
            if (state.controller === me || sharer === me) {
                await this._writeRemoteControlState(false);
            }
            return;
        }

        if (!sharer || me === sharer) return;
        await this._writeRemoteControlState(true);
    }

    _currentSharer() {
        return this.contentView.display.streamUser
            || this._rcState?.sharer
            || null;
    }

    resumeRemoteControl() {
        if (!this._rcState?.enabled || this._rcState.sharer !== this.sdata.me) return;
        if (!this._rcAgent?.resumeControl()) this._connectAgent();
    }

    pauseRemoteControl() {
        if (!this._rcState?.enabled || this._rcState.sharer !== this.sdata.me) return;
        this._rcAgent?.pauseControl();
    }

    async _writeRemoteControlState(enabled) {
        const sharer = this._currentSharer();
        await this.sdata.set(`remote-control/${RC_STATE_KEY}`, {
            enabled,
            controller: enabled ? this.sdata.me : null,
            sharer,
            surface: this._displaySurface || this._rcState?.surface || null,
            controlId: enabled ? `${Date.now()}-${Math.random()}` : null,
        });
    }

    _applyRemoteControlState(state, reason = "remote_control_state_changed") {
        if (state?.sharer !== this.contentView.display.streamUser ||
            this.contentView.contentType !== "stream") state = null;
        if (state?.controlId !== this._rcState?.controlId) this._rcCursor = null;
        this._rcState = state;
        const streaming = this.contentView.contentType === "stream";
        const enabled = !!(state && state.enabled && streaming);
        const me = this.sdata.me;
        const isController = enabled && state.controller === me;
        const isReceiver = enabled && state.sharer === me;

        if (isController) {
            if (!this._rcPublisher) {
                this._rcPublisher = new RemoteControlPublisher((payload) => {
                    this.session.videoCall?.sendData(RC_DATA_PATH, payload);
                }, this._rcMoveMode);
                this.contentView.content.streamCanvas.addEventListener("pointerleave", this._cancelSettledMove);
                window.addEventListener("blur", this._cancelSettledMove);
                window.addEventListener("rc-move-mode", this._changeMoveMode);
                console.info("remote-control move mode", this._rcPublisher.moveMode);
            }
        } else {
            this._setKeysArmed(false);
            if (this._rcPublisher) {
                this.contentView.content.streamCanvas.removeEventListener("pointerleave", this._cancelSettledMove);
                window.removeEventListener("blur", this._cancelSettledMove);
                window.removeEventListener("rc-move-mode", this._changeMoveMode);
                this._rcPublisher.stop();
                this._rcPublisher = null;
            }
        }

        if (isReceiver) this._connectAgent();
        else this._disconnectAgent(reason);
        if (!enabled) this._rcPublishedStatus = null;
        this._renderRemoteControlState();
    }

    _currentRemoteStatusCode() {
        const state = this._rcState;
        const status = this._rcStatus;
        if (!state?.enabled || !status || status.sharer !== state.sharer || status.controller !== state.controller || status.controlId !== state.controlId) {
            return "checking";
        }
        return status.code || "checking";
    }

    _renderRemoteControlState() {
        const state = this._rcState;
        const enabled = !!(state?.enabled && this.contentView.contentType === "stream");
        const isController = enabled && state.controller === this.sdata.me;
        const isReceiver = enabled && state.sharer === this.sdata.me;
        const statusCode = this._currentRemoteStatusCode();
        if (!isController || statusCode !== "ready") {
            this._rcPublisher?.stop();
            this._cancelFrameSample();
            this._rcCursor = null;
        }
        this._renderCursor();
        this._setKeysArmed(isController && statusCode === "ready");
        this.contentView.setRemoteControl({
            enabled,
            isController,
            isReceiver,
            statusCode,
            surface: state?.surface || this._displaySurface,
            agentConnected: !!(this._rcAgent && this._rcAgent.connected),
            agentMapped: !!(this._rcAgent && this._rcAgent.bounds),
        });
    }

    _renderCursor() {
        // In off mode the remote pointer does not follow local hover.
        const canvas = this.contentView.content?.streamCanvas;
        if (canvas) canvas.style.cursor = this._rcPublisher?.moveMode === "off" ? "" : this._rcCursor || "";
    }

    _publishRemoteStatus(info) {
        const state = this._rcState;
        if (!state?.enabled || state.sharer !== this.sdata.me) return;
        const code = info.connected ? info.code || "checking" : "agent_offline";
        const key = `${state.controlId}:${code}`;
        if (this._rcPublishedStatus === key) return;
        this._rcPublishedStatus = key;
        this._rcStatus = { code, sharer: state.sharer, controller: state.controller, controlId: state.controlId };
        this._renderRemoteControlState();
        this.sdata.set(`remote-control/${RC_STATUS_KEY}`, this._rcStatus);
    }

    _connectAgent() {
        if (!this._rcAgent) {
            this._rcAgent = new RemoteAgentClient({
                onStatus: (info) => this._publishRemoteStatus(info),
                onCursor: ({controlId, shape}) => {
                    if (this._rcState?.sharer !== this.sdata.me || this._currentRemoteStatusCode() !== "ready") return;
                    if (!remoteCursorStyle({controlId, shape}, this._rcState.controlId)) return;
                    this.session.videoCall?.sendData(RC_CURSOR_PATH, {controlId, shape});
                },
                getSessionInfo: () => {
                    const ua = navigator.userAgent;
                    const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox"
                        : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
                    return { meeting: this.sdata.sid || "", browser, tab: document.title,
                        controlId: this._rcState?.controlId || "",
                        captureId: String(this._contentInfo?.url ?? "") };
                },
            });
        }
        this._rcAgent.connect();
        this._matchAgentSurface();
        const video = this.contentView.content?.video;
        if (video && !(video.videoWidth > 0)) {
            video.addEventListener("loadedmetadata", () => this._matchAgentSurface(), { once: true });
        }
    }

    _captureVideoSize() {
        const stream = this._shareScreen?.stream;
        const track = stream?.getVideoTracks?.()[0];
        const settings = track?.getSettings?.() || {};
        const video = this.contentView.content?.video;
        const width = Number(video?.videoWidth || settings.width || 0);
        const height = Number(video?.videoHeight || settings.height || 0);
        const surface = this._displaySurface || settings.displaySurface || this._rcState?.surface || "window";
        return { width, height, surface };
    }

    _matchAgentSurface() {
        if (!this._rcAgent) return;
        const info = this._captureVideoSize();
        if (!(info.width > 0 && info.height > 0)) return;
        this._rcAgent.matchSurface(info);
    }

    _disconnectAgent(reason = "remote_control_disabled") {
        if (!this._rcAgent) return;
        this._rcAgent.send({ type: "key.releaseAll" });
        this._rcAgent.disconnect(reason);
    }

    _cancelSettledMove = () => this._rcPublisher?.cancelSettle();

    _onRemoteInput(detail) {
        const pub = this._rcPublisher;
        if (!pub || !detail || this._currentRemoteStatusCode() !== "ready") return;
        const { type } = detail;
        if (type === "pointerdown") {
            pub.pressed = true;
            pub.sentButtonDown = false;
            pub.queueMove(detail);
            return;
        }
        if (type === "pointermove") {
            if (pub.pressed && !pub.sentButtonDown && detail.drag) {
                pub.emitButton(detail.start, "down", detail.button);
                pub.sentButtonDown = true;
            }
            pub.queueMove(detail);
            return;
        }
        if (type === "pointerup") {
            if (!pub.pressed) return;
            pub.pressed = false;
            if (pub.sentButtonDown) {
                pub.emitButton(detail, "up", detail.button);
            } else {
                pub.emitClick(detail, detail.button, detail.clicks);
                this._sampleRemoteFrame(pub.moveMode);
            }
            pub.sentButtonDown = false;
            return;
        }
        if (type === "scroll") {
            pub.emitScroll(detail, detail.dx, detail.dy);
        }
    }

    _cancelFrameSample() {
        if (!this._frameSample) return;
        const { video, id } = this._frameSample;
        video.cancelVideoFrameCallback(id);
        this._frameSample = null;
    }

    _sampleRemoteFrame(mode) {
        // The next frame can predate the click. Measure video age, not action latency.
        const video = this.contentView.content?.video;
        if (!video?.requestVideoFrameCallback) return;
        this._cancelFrameSample();
        const id = video.requestVideoFrameCallback((now, frame) => {
            this._frameSample = null;
            console.info("remote-control video sample", {
                mode,
                captureToCallbackMs: Number.isFinite(frame.captureTime) ? Math.round(now - frame.captureTime) : null,
                receiveToCallbackMs: Number.isFinite(frame.receiveTime) ? Math.round(now - frame.receiveTime) : null,
            });
        });
        this._frameSample = { video, id };
    }

    _setKeysArmed(on) {
        const next = !!on;
        if (next === this._rcKeysArmed) return;
        if (!next) this._releaseHeldKeys();
        this._rcKeysArmed = next;
        if (next) {
            window.addEventListener("keydown", this._onRcKeyDown, true);
            window.addEventListener("keyup", this._onRcKeyUp, true);
            window.addEventListener("blur", this._onRcWindowBlur);
        } else {
            window.removeEventListener("keydown", this._onRcKeyDown, true);
            window.removeEventListener("keyup", this._onRcKeyUp, true);
            window.removeEventListener("blur", this._onRcWindowBlur);
        }
    }

    _isEditableTarget(ev) {
        const t = ev.composedPath?.()[0] || ev.target;
        if (!t) return false;
        const tag = t.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
        return !!t.isContentEditable;
    }

    _onRcKeyDown = (ev) => {
        if (!this._rcKeysArmed || !this._rcPublisher) return;
        if (ev.isComposing || ev.key === "Process" || ev.key === "Dead" || ev.repeat || !ev.code) return;
        if (this._isEditableTarget(ev)) return;
        if (ev.code === "Escape") {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            this._setKeysArmed(false);
            return;
        }
        if (ev.metaKey && (ev.code === "KeyQ" || ev.key === "q" || ev.key === "Q")) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            return;
        }
        ev.preventDefault();
        ev.stopImmediatePropagation();
        this._rcHeldKeys.add(ev.code);
        this._rcPublisher.emitKey("key.down", ev);
    };

    _onRcKeyUp = (ev) => {
        if (!this._rcKeysArmed || !this._rcPublisher) return;
        if (ev.isComposing || ev.key === "Process" || ev.key === "Dead" || !ev.code) return;
        if (this._isEditableTarget(ev)) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        this._rcHeldKeys.delete(ev.code);
        this._rcPublisher.emitKey("key.up", ev);
    };

    _onRcWindowBlur = () => {
        this._releaseHeldKeys();
    };

    _releaseHeldKeys() {
        const pub = this._rcPublisher;
        const codes = [...this._rcHeldKeys];
        this._rcHeldKeys.clear();
        if (!pub || !codes.length) return;
        for (const code of codes) {
            pub.send(pub.formatKey("key.up", code, "", []));
        }
        pub.emitReleaseAll();
    }

    _onRemoteRtc(value) {
        if (!this._rcState?.enabled || this._rcState.sharer !== this.sdata.me) return;
        this._injectRemoteCommand(toAgentCommand(parseStreamPayload(value)));
    }

    _injectRemoteCommand(command) {
        if (!command) return;
        if (!this._rcAgent?.bounds && command.type !== "key.releaseAll") return;
        const wire = toAgentWire(command, this._rcAgent?.bounds || null);
        if (wire && command.type !== "key.releaseAll") {
            wire.surfaceId = this._rcAgent.surfaceId;
            if (command.type.startsWith("mouse.")) {
                wire.nx = command.nx;
                wire.ny = command.ny;
            }
        }
        const injected = !!(wire && this._rcAgent && this._rcAgent.send(wire));
        const discrete = command.type !== "mouse.move";
        this._rcInjectCount += 1;
        if (discrete || this._rcInjectCount <= 5 || this._rcInjectCount % 20 === 0) {
            console.log("%cremote-control", "color:#3d9a6a", command, injected ? wire : "not injected");
        }
    }

    clearRemoteControl(reason = "control_cleared") {
        console.log("remote-control cleared", {reason, wasEnabled: !!this._rcState?.enabled});
        this._displaySurface = null;
        this._rcStatus = null;
        this._applyRemoteControlState(null, reason);
        this.sdata.set("remote-control", null);
    }

    /**
     * Stops sharing the current screen
     */
    stopSharing(reason = "screen_share_stopped"){
        if (this._isSharing) {
            let stream = this._shareScreen.stream;
            if (stream instanceof MediaStream) {
                clearEndedEvents(stream);
                stream.getTracks().forEach((track) => track.stop());
            }
            this._isSharing = false;
            this.clearRemoteControl(reason);
        }
    }

    /**
     * Opens the whiteboard for annotation, clearing any shared content.
     * @return {Promise<void>}
     */
    async openWhiteboard() {
        this.clearContent();
        await this.session.openWindow("shareContent");
    }

    /**
     * Stops our screen share and, if the shared content is our stream, clears
     * it from the database, so it doesn't stay set to a stream that has
     * stopped (the screen button would then show "stop" with nothing shared).
     * @return {Promise<void>}
     */
    async endScreenShare(reason = "screen_share_ended") {
        this.stopSharing(reason);
        const info = this._contentInfo;
        if (info?.type === "stream" && info.page === this.sdata.me) {
            this.contentView.setStream(null, this.sdata.me);
            await Promise.all([
                this.sdata.set("content-transform", null),
                this.sdata.set("content-info", null),
            ]);
        }
    }

    /**
     * Stops sharing any file or screen (ours or the other user's) leaving
     * just the whiteboard, the annotations are kept.
     * @return {Promise<void>}
     */
    async clearContent() {
        this.stopSharing("shared_content_cleared");
        this.clearRemoteControl("shared_content_cleared");
        this.contentView.setStream(null, this.sdata.me);
        await Promise.all([
            this.sdata.set("content-transform", null),
            this.sdata.set("content-info", null),
        ]);
    }

    async close(){
        this.endScreenShare("share_window_closed");
        await this.session.openWindow("default");
    }

    /**
     * Shares the size of each user's content area, so that everyone sees
     * the content framed with the participant's aspect ratio. On a larger
     * screen (normally the host's) the parts the participant can not see
     * are dimmed by the view's border frame.
     */
    _initialiseViewAspect() {
        const { me } = this.sdata;
        const view = this.contentView;
        const sizes = { host: null, participant: null };

        const isValid = (s) => s != null && s.x > 1 && s.y > 1;
        const chooseAspect = () => {
            let size = sizes[me];
            if (this.sdata.isUserActive("participant") && isValid(sizes.participant)) {
                size = sizes.participant;
            }
            view.viewAspect = isValid(size) ? size.x / size.y : null;
        }

        const publish = (size) => {
            sizes[me] = size;
            this.sdata.set(`view-size/${me}`, size);
            chooseAspect();
        }
        view.root.addEventListener("areasize", (e) => publish(e.size));
        if (view.areaSize) publish(view.areaSize);

        this.sdata.onValue("view-size", (val) => {
            for (let user of ["host", "participant"]) {
                if (user !== me) sizes[user] = val?.[user] ?? null;
            }
            chooseAspect();
        });

        this.sdata.onUser("joined", chooseAspect);
        this.sdata.onUser("left", chooseAspect);
    }

    async initialise(){
        // sync the annotations with the other user
        this.contentView.whiteboard.setFirebaseFrame(this.sdata.child("whiteboard"));



        this._initialiseViewAspect();

        // the local user's uploaded files (every user only sees their own)
        this.sdata.onValue(`files/${this.sdata.me}`, (files) => {
            this._files = toFileList(files);
            this.contentView.fileList.files = this._files;
        });

        // the host locks / unlocks the participant's buttons
        const tools = this.contentView.tools;
        tools.canLock = this.sdata.me === "host";
        this.sdata.onValue("locked", (locked) => tools.locked = locked === true);

        // sync the widgets (which one is displayed and each widget's state).
        // Setting .state does not dispatch "change", so this doesn't echo.
        const widgets = this.contentView.widgets;
        widgets.addEventListener("change", () => {
            const state = widgets.state;
            console.log("Widgets changed:", state);
            this.sdata.set("widgets", state);
        });
        this.sdata.onValue("widgets", (state) => {
            console.log("Widgets updated from sdata:", state);
            widgets.state = state;
        });

        let signaler = new RTCSignaler(this.sdata.child("rtc"));

        // create a placeholder stream until a screen is shared
        let [width, height] = [640, 480];
        let canvas = Object.assign(new SvgPlus("canvas"), {width, height});
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        let stream = canvas.captureStream();
        ctx.fillRect(0, 0, width, height);
        // a silent audio track so that screen share sound can be sent later
        stream.addTrack(createSilentAudioTrack());

        this.contentView.display.localUser = this.sdata.me;

        this._shareScreen = new ConnectionManager(false, {video: true}, (connection) => {
            return !connection.isICEConnected;
        });

        this._shareScreen.on("state", (data) => {
            if (data.remoteStream && data.video != null) {
                this.contentView.setStream(data.remoteStream, this.sdata.them);
            }
        })
        this._shareScreen.start(this.sdata.iceServers, stream, signaler);

        // a screen share of ours from a previous session can not be resumed
        let contentInfo = await this.sdata.get("content-info");
        this._contentInfo = contentInfo;
        if (contentInfo !== null && contentInfo.type === "stream" && contentInfo.page === this.sdata.me) {
            await this.endScreenShare();
            await this.session.openWindow("default");
        }

        this.sdata.onValue("content-info", (contentInfo) => {
            this._contentInfo = contentInfo;
            // the other user started sharing, or shared a file
            if (contentInfo === null || contentInfo.type !== "stream" || contentInfo.page !== this.sdata.me) {
                this.stopSharing();
            }
            this.contentView.updateContentInfo(contentInfo);
            this._applyRemoteControlState(this._rcState, "shared_content_changed");
        })

        this.sdata.onValue(`remote-control/${RC_STATE_KEY}`, (state) => {
            this._applyRemoteControlState(state);
        });
        this.sdata.onValue(`remote-control/${RC_STATUS_KEY}`, (status) => {
            this._rcStatus = status;
            this._renderRemoteControlState();
        });
        this.session.videoCall.addEventListener(RC_CURSOR_PATH, ({data}) => {
            if (!this._rcPublisher || this._currentRemoteStatusCode() !== "ready") return;
            const style = remoteCursorStyle(data, this._rcState.controlId);
            if (!style) return;
            this._rcCursor = style;
            this._renderCursor();
        });
        this.session.videoCall.addEventListener(RC_DATA_PATH, ({ data }) => {
            this._onRemoteRtc(data);
        });

        this.sdata.onValue("content-transform", (view) => {
            // ignore the old string format "scale,x,y,mode"
            if (typeof view === "object" && view !== null) {
                this.contentView.view = view;
            }
        })
    }

    /* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */
    /* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ STATIC ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */
    /* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */

    static async loadResources() {
        await DiceWidget.load();
    }

    static get layers() {
        return {
            contentView: {
                type: "area",
                area: "fullAspectArea",
                index: 60,
            }
        }
    }

    static get name(){
        return "shareContent"
    }

    static get firebaseName(){
        return "share-content"
    }
}
