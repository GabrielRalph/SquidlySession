import { SvgPlus } from "../../SvgPlus/4.js";
import { Features } from "../features-interface.js";
import { ShareContentView, MAX_USER_FILES } from "./share-content-view.js";
import { RTCSignaler } from "../../Utilities/WebRTC/rtc-signaler.js";
import { ConnectionManager } from "../../Utilities/WebRTC/webrtc-base.js";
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

    /** The local user's uploaded files, newest first.
     * @type {UserFile[]} */
    _files = [];

    constructor(session, sdata){
        super(session, sdata)
        this.contentView = new ShareContentView(this);
        this.contentView.root.events = {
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
            surfaceSwitching: "include",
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
            this.endScreenShare();
            this.session.openWindow("default");
        }

        // clear old stream events
        clearEndedEvents(oldStream);

        // set the stream to the connection manager and content view
        this._shareScreen.replaceStream(stream);
        this.contentView.setStream(stream, this.sdata.me);
        this._isSharing = true;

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
     * Stops sharing the current screen
     */
    stopSharing(){
        if (this._isSharing) {
            let stream = this._shareScreen.stream;
            if (stream instanceof MediaStream) {
                clearEndedEvents(stream);
                stream.getTracks().forEach((track) => track.stop());
            }
            this._isSharing = false;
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
    async endScreenShare() {
        this.stopSharing();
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
        this.stopSharing();
        this.contentView.setStream(null, this.sdata.me);
        await Promise.all([
            this.sdata.set("content-transform", null),
            this.sdata.set("content-info", null),
        ]);
    }

    async close(){
        this.endScreenShare();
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
        })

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
