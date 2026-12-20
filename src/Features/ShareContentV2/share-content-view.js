import { remoteControlStatusCopy } from "../ShareContent/remote-control-status.js";
import { SvgPlus } from "../../SvgPlus/4.js";
import { GridCard, GridIcon, GridLayout } from "../../Utilities/GridLayout/grid-icons.js";
import { WhiteBoardTools } from "./whiteboard-tools.js";
import { relURL } from "../../Utilities/usefull-funcs.js";
import { AccessEvent } from "../../Utilities/Buttons/access-buttons.js";
import { OccupiableWindow } from "../features-interface.js";
import { WhiteBoard } from "./WhiteBoard/whiteboard.js";
import { ContentDisplay } from "./content-display.js";
import { TimerWidget } from "./Widgets/Timer/timer.js";
import HINT_TEXT from "./hint-text.js";
import { DiceWidget } from "./Widgets/Dice/dice-widget.js";

const SPACE = 4;
const BORDER_RADIUS = 14;
const BORDER = 4;

class GL extends GridLayout {
    getBorderStyle() {
        return [BORDER_RADIUS, BORDER]
    }
}



/** The most files a user can keep in their file list, uploading another
 *  replaces the oldest. */
export const MAX_USER_FILES = 7;

/**
 * @typedef {Object} UserFile a file the user uploaded (see ShareContent)
 * @property {string} id    database key
 * @property {string} name  original file name
 * @property {"pdf"|"image"} type
 * @property {string} url   download url
 * @property {string} path  storage path, relative to the feature's frame
 * @property {number} size  bytes
 * @property {number} time  upload time (ms)
 */

/**
 * The list of files the local user has uploaded, shown in place of the
 * widgets. It is local to each user (not synced), every user only sees
 * their own files.
 *
 * Events:
 *   "add"     AccessEvent, the add button was clicked (choose a new file)
 *   "select"  AccessEvent, a file was clicked, event.file is the UserFile
 */
class UserFileList extends GL {
    /** @type {UserFile[]} */
    #files = [];
    #sharedURL = null;

    constructor() {
        super(MAX_USER_FILES, 8);
        this.class = "dynamic-options";

        this.addGridIcon({
            colorTheme: "action",
            symbol: "add",
            events: {
                "access-click": (e) => this.dispatchEvent(new AccessEvent("add", e))
            },
            props: {hint: HINT_TEXT.AddFile}
        }, 0, 0);

        /** @type {GridIcon[]} */
        this.fileIcons = [];
        for (let i = 0; i < MAX_USER_FILES; i++) {
            const icon = this.addGridIcon({
                symbol: "pdf-file",
                colorTheme: "file-icon",
                hidden: true,
                events: {
                    "access-click": (e) => {
                        const file = this.#files[i];
                        if (!file) return;
                        const event = new AccessEvent("select", e);
                        event.file = file;
                        this.dispatchEvent(event);
                    }
                },
            }, i, [1, 4]);
            this.fileIcons.push(icon);
        }
    }

    /** The user's files, newest first (at most MAX_USER_FILES are shown).
     * @param {UserFile[]} files */
    set files(files) {
        this.#files = Array.isArray(files) ? files.slice(0, MAX_USER_FILES) : [];
        this.fileIcons.forEach((icon, i) => {
            const file = this.#files[i];
            // toggle the attribute directly, see ShareContentTools.updatePageIcons
            icon.toggleAttribute("i-hidden", !file);
            if (file) {
                icon.symbol = file.type === "pdf" ? "pdf-file" : file.url;
                icon.displayValue = file.name;
            }
        });
        this.#highlightShared();
    }
    get files() {
        return this.#files;
    }

    /** The url of the shared content, its file is highlighted.
     * @param {?string} url */
    set sharedURL(url) {
        this.#sharedURL = url ?? null;
        this.#highlightShared();
    }

    #highlightShared() {
        this.fileIcons.forEach((icon, i) => {
            icon.highlight = this.#sharedURL !== null && this.#files[i]?.url === this.#sharedURL;
        });
    }
}


/**
 * The widgets (e.g. the timer) shown beside the share tools. Only one widget
 * is displayed at a time. Each widget has a `state` getter / setter and
 * dispatches a "change" event when the user changes its state.
 *
 * Events:
 *   "change"  the user changed the displayed widget or a widget's state,
 *             read .state to get the new state. Not dispatched when .state
 *             is set (e.g. from the database), so syncing doesn't echo.
 */
class ShareWidgets extends GL {
    #currentWidget = null;
    constructor() {
        super(7, 8);
        this.class = "dynamic-options"
        this.widgets = {
            timer: new TimerWidget(),
            dice: new DiceWidget()
        }

        for (const widgetName in this.widgets) {
            const widget = this.widgets[widgetName];
            // Relay change events from individual widgets to the ShareWidgets
            // component itself. Only the widget's own change events count:
            // change events from its inner elements (e.g. native <input>
            // change events) bubble up through it as well.
            widget.addEventListener("change", (e) => {
                e.stopPropagation();
                if (e.target === widget) this.#dispatchChange();
            });
        }
    }

    #dispatchChange() {
        this.dispatchEvent(new CustomEvent("change"));
    }

    /** Icons that open each widget, highlighted while their widget is shown.
     * @type {Object<string, GridIcon>} */
    #icons = {};

    /** Registers the icon that opens a widget so it is highlighted while the
     *  widget is shown.
     * @param {string} widgetName
     * @param {GridIcon} icon */
    setIcon(widgetName, icon) {
        this.#icons[widgetName] = icon;
        this.#highlightIcons();
    }

    #highlightIcons() {
        for (const [name, icon] of Object.entries(this.#icons)) {
            icon.highlight = name === this.#currentWidget;
        }
    }

    /** Shows the widget, or hides it if it is already shown (user action,
     *  dispatches "change").
     * @param {string} widgetName */
    toggleWidget(widgetName) {
        this.widget = widgetName === this.#currentWidget ? null : widgetName;
        this.#dispatchChange();
    }

    /** The name of the displayed widget, null for none.
     * @param {?string} widgetName */
    set widget(widgetName) {
        if (!(widgetName in this.widgets)) widgetName = null;
        if (widgetName === this.#currentWidget) return;

        if (this.#currentWidget !== null) {
            this.widgets[this.#currentWidget].remove();
        }
        this.#currentWidget = widgetName;
        this.#highlightIcons();
        if (widgetName !== null) {
            const t = this.widgets[widgetName];
            const [r, c] = t.size;
            const [, fc] = this.size;
            this.add(t, [0, r-1], [fc-c, fc-1])
        }
    }

    get widget() {
        return this.#currentWidget;
    }

    get state() {
        return {
            widget: this.#currentWidget,
            widgetStates: Object.fromEntries(Object.entries(this.widgets).map(([name, widget]) => [name, widget.state]))
        };
    }

    set state(state) {
        const {widget = null, widgetStates = null} = state || {};
        this.widget = widget;
        if (typeof widgetStates === "object" && widgetStates !== null) {
            for (const [name, widgetState] of Object.entries(widgetStates)) {
                if (name in this.widgets) {
                    this.widgets[name].state = widgetState;
                }
            }
        }
    }
}

class ShareContentTools extends SvgPlus {
    /**
     * @param {WhiteBoard} whiteboard the whiteboard the tools control
     * @param {ContentDisplay} display the content display
     * @param {(name: string, e: Event) => void} dispatch dispatches a view event
     */
    constructor(whiteboard, display, dispatch) {
        super("div");
        this.class = "sc-tools";

        const wbt = new WhiteBoardTools(GL);
        this.shareWidgets = new ShareWidgets();
        /** the local user's uploaded files, shown on top of the widgets */
        this.fileList = new UserFileList();
        this._fileListOpen = false;

        wbt.connect(whiteboard);
        this.whiteboardTools = wbt;
        this.whiteboard = whiteboard;

        const staticTools = this.createChild(GL, {class: "static"}, 1, 2)

        this._annotating = false;
        const [_, modeIcon] = staticTools.addGridIcons([
            {
                symbol: "close",
                colorTheme: "action",
                events: {
                    "access-click": (e) => dispatch("close", e)
                }
            },
            {
                symbol: "pen",
                colorTheme: "action",
                type: "folder",
                events: {
                    "access-click": () => this.annotating = !this.annotating
                },
                props: {hint: HINT_TEXT.Annotate},
                styles: {
                    "--hint-cols": 2,
                }
            },
        ])
        this.modeIcon = modeIcon;

        const shareTools = this.createChild(GL, {class: "dynamic"}, 1, 8)
        const [screenIcon, fileIcon, timer, dice, prevIcon, nextIcon] = shareTools.addGridIcons([
            {
                symbol: "screen",
                colorTheme: "action",
                events: {
                    "access-click": (e) => dispatch("screen", e)
                },
                props: {hint: HINT_TEXT.ShareScreen}
            },
            {
                symbol: "file",
                colorTheme: "action",
                events: {
                    "access-click": (e) => dispatch("file", e)
                },
                props: {hint: HINT_TEXT.ShareFile}
            },
            {
                symbol: "timer",
                colorTheme: "action",
                events: {
                    "access-click": (e) => this.#toggleWidget("timer")
                },
                props: {hint: HINT_TEXT.Timer}
            },
            {
                symbol: "dice_icon",
                colorTheme: "action",
                events: {
                    "access-click": (e) => this.#toggleWidget("dice")
                },
                props: {hint: HINT_TEXT.DiceRoller}
            },
            {
                symbol: "leftArrow",
                colorTheme: "action",
                hidden: true,
                events: {
                    "access-click": () => display.page--
                },
            },
            {
                symbol: "rightArrow",
                colorTheme: "action",
                hidden: true,
                events: {
                    "access-click": () => display.page++
                }
            },
        ])
        // locks the participant's buttons, only shown to the host (see canLock)
        this.lockIcon = shareTools.addGridIcon({
            symbol: "unlocked",
            colorTheme: "action",
            events: {
                "access-click": (e) => dispatch("lock", e)
            },
            props: {hint: HINT_TEXT.Lock, "hint-position": "bottom-left"}
        }, 0, 7);
        this.canLock = false;

        this.shareTools = shareTools;
        this.shareWidgets.setIcon("timer", timer);
        this.shareWidgets.setIcon("dice", dice)
        this.pageIcons = [prevIcon, nextIcon];
        this.screenIcon = screenIcon;
        this.fileIcon = fileIcon;

        this.display = display;
        display.addEventListener("pagestate", () => this.updatePageIcons());

        this.contentType = null;
        this.annotating = false;
    }

    /** Toggles a widget, closing the file list so it isn't covered. */
    #toggleWidget(name) {
        this.fileListOpen = false;
        this.shareWidgets.toggleWidget(name);
    }

    /** True while the file list is shown on top of the widgets. The list
     *  is local, opening it doesn't change the widgets shared with the
     *  other user, they stay shown underneath it.
     * @param {boolean} value */
    set fileListOpen(value) {
        value = !!value;
        this._fileListOpen = value;
        this.fileIcon.highlight = value;
        if (!this.annotating) this.#showOptions();
    }
    get fileListOpen() {
        return this._fileListOpen;
    }

    /** Shows the widgets beside the share tools, with the file list on top
     *  of them when it is open (both share the same grid cell, the later
     *  child is drawn above). */
    #showOptions() {
        this.appendChild(this.shareWidgets);
        if (this._fileListOpen) {
            this.appendChild(this.fileList);
        } else {
            this.fileList.remove();
        }
    }

    /** Shows the page arrows only for a loaded pdf with more than one page,
     *  disabling the back arrow on the first page and the next arrow on the
     *  last page. */
    updatePageIcons() {
        const {display} = this;
        const total = display.displayType === "pdf" && display.pdfDoc ? display.totalPages : 0;
        const [prev, next] = this.pageIcons;
        // toggle the attribute directly: GridIcon's "hidden" setter is shadowed
        // by HTMLElement.hidden when SvgPlus extends the element
        for (const icon of this.pageIcons) icon.toggleAttribute("i-hidden", total <= 1);
        prev.disabled = display.page <= 1;
        next.disabled = display.page >= total;
    }

    /** Shows the lock button (for the host only).
     * @param {boolean} value */
    set canLock(value) {
        this._canLock = !!value;
        // toggle the attribute directly, see updatePageIcons
        this.lockIcon.toggleAttribute("i-hidden", !this._canLock);
    }
    get canLock() {
        return this._canLock;
    }

    /** True when the participant's buttons are locked by the host. The
     *  host's lock button is highlighted, while for the participant every
     *  button is disabled, the annotation tools are closed and the content
     *  can't be panned or zoomed.
     * @param {boolean} value */
    set locked(value) {
        value = !!value;
        this._locked = value;
        this.lockIcon.highlight = value;
        this.lockIcon.symbol = value ? "locked" : "unlocked";
        const disable = value && !this.canLock;
        if (disable && this.annotating) this.annotating = false;
        this.toggleAttribute("locked", disable);
        // the participant can't pan / zoom either, they follow the host's view
        this.whiteboard.isViewLocked = disable;
    }
    get locked() {
        return this._locked ?? false;
    }

    /** The type of the shared content. The screen / file icons show a stop
     *  symbol while a screen / file is being shared.
     * @param {?string} type "pdf", "image", "stream" or null */
    set contentType(type) {
        this.updatePageIcons();

        const setIcon = (icon, on, onSymbol, offSymbol) => {
            icon.symbol = on ? onSymbol : offSymbol;
            icon.styles = {"--i-color-1": on ? "white" : null};
        }
        setIcon(this.screenIcon, type === "stream", "screen-pause", "screen");
        setIcon(this.fileIcon, type === "pdf" || type === "image", "file-close", "file");
    }

    /** True when the whiteboard tools are shown, false when the share tools
     *  are shown and the board uses the pan tool (dragging pans the content
     *  and its annotations). Zooming works in both modes. */
    set annotating(value) {
        value = !!value;
        const wbt = this.whiteboardTools;
        if (value) {
            this.shareTools.remove()
            this.appendChild(wbt.tools)
            this.appendChild(wbt.options)
            this.shareWidgets.remove()
            this.modeIcon.symbol = "share-doc"
            this.modeIcon.props = {hint: HINT_TEXT.BackToSharing}
            this.fileList.remove()
            wbt.selectTool("pen")
        } else {
            // close menus and stop drawing
            wbt.openMenu(null)
            wbt.selectTool(null)
            wbt.options.remove()
            wbt.tools.remove()
            this.appendChild(this.shareTools)
            this.#showOptions()
            this.modeIcon.symbol = "pen";
            this.modeIcon.props = {hint: HINT_TEXT.Annotate};
        }
        this._annotating = value;
    }
    get annotating() {
        return this._annotating;
    }
}

/**
 * The share content window: shows the shared file / screen with a
 * whiteboard on top for annotating. The whiteboard is linked to the shared
 * content (see WhiteBoard.linkToElement), so the content behaves like the
 * board's background: panning and zooming the board moves both together.
 *
 * Events (dispatched on .root):
 *   "close", "screen", "clear", "file", "lock"  AccessEvents from the tool buttons
 *   "add-file"         AccessEvent, the file list's add button was clicked
 *   "select-file"      AccessEvent, a file in the file list was clicked,
 *                      event.file is the UserFile
 *   "page"             the user changed the pdf page (see .page)
 *   "viewchange"       the user panned/zoomed, event.view (see .view)
 *   "areasize"         the content area was resized, event.size {x, y} (px)
 */
export class ShareContentView extends OccupiableWindow {
    /** @param {import("./share-content.js").default} [feature] */
    constructor(feature = null) {
        super("share-content-view");
        this.shareContent = feature;

        const contentArea = this.root.createChild("div", {class: "content-grid"})
                 .createChild("div", {class: "content-cell"})
                 .createChild("div", {class: "content-area"});

        /** @type {ContentDisplay} */
        this.display = contentArea.createChild(ContentDisplay);
        this.display.addEventListener("page", () => this.root.dispatchEvent(new Event("page")));

        /** @type {WhiteBoard} */
        this.whiteboard = contentArea.createChild(WhiteBoard);

        // the content acts as the board's background
        const link = () => this.whiteboard.linkToElement(this.display.activeElement);
        this.display.addEventListener("displaychange", link);
        link();
        this.whiteboard.addEventListener("viewchange", (e) => {
            const event = new Event("viewchange");
            event.view = e.detail.view;
            this.root.dispatchEvent(event);
        });

        // masks the parts of the content area the participant can not see
        contentArea.createChild("border-frame");

        // the loader sits above the whiteboard
        contentArea.appendChild(this.display.loader);

        // report the size of the content area (ignoring hidden / zero sizes)
        this.contentArea = contentArea;
        this.areaSize = null;
        new ResizeObserver((entries) => {
            const {width, height} = entries[0].contentRect;
            if (width > 1 && height > 1) {
                this.areaSize = {x: width, y: height};
                const event = new Event("areasize");
                event.size = this.areaSize;
                this.root.dispatchEvent(event);
            }
        }).observe(contentArea);

        const dispatch = (name, e) => this.root.dispatchEvent(new AccessEvent(name, e));
        this.tools = this.root.createChild(ShareContentTools, {}, this.whiteboard, this.display, dispatch);

        this.content.onRemoteInput = (detail) => {
            this.root.dispatchEvent(new CustomEvent("rc-input", {detail}));
        };
        [this.remoteControlButton, this.remoteControlAction] =
            this.tools.shareTools.addGridIcons([
                {symbol: "control", props: {hint: "Remote control"}, events: {
                    "access-click": (e) => dispatch("remote-control", e)
                }},
                {symbol: "pause", props: {hint: "Pause remote control"}, events: {
                    "access-click": (e) => dispatch(this._remoteStatusCode === "ready" ? "rc-pause" : "rc-resume", e)
                }},
            ], 0, 6);
        this.remoteControlNotice = contentArea.createChild("div", {class: "remote-control-notice"});
        this.remoteControlNoticeTitle = this.remoteControlNotice.createChild("strong");
        this.remoteControlNoticeDetail = this.remoteControlNotice.createChild("span");
        this.setRemoteControl();

        // the aac button in the text options gets text with the aac grid,
        // returning to this window afterwards
        this.tools.whiteboardTools.getText = async () => {
            const aac = this.shareContent?.session.aacGrid;
            if (!aac) return null;

            // keep sharing the screen while away getting the text
            this._keepShareOnClose = true;
            const text = await aac.getText("shareContent", {
                returnIconSymbol: "whiteboard",
                sendIconSymbol: "whiteboard"
            });
            this._keepShareOnClose = false;

            // the aac grid was closed without coming back (another window
            // was opened), so end the screen share as closing would have
            if (!this._isOpen) this.shareContent?.endScreenShare();
            return text;
        };

        /** @type {ShareWidgets} */
        this.widgets = this.tools.shareWidgets;

        /** @type {UserFileList} */
        this.fileList = this.tools.fileList;
        this.fileList.addEventListener("add", (e) => dispatch("add-file", e));
        this.fileList.addEventListener("select", (e) => {
            const event = new AccessEvent("select-file", e);
            event.file = e.file;
            this.root.dispatchEvent(event);
        });

        this.root.styles = {
            "--border-radius": BORDER_RADIUS + "px",
            "--grid-layout-gap": SPACE + "px",
            "--space": SPACE + "px",
        }
    }

    /* ~~~~~~~~~~~~~~~~~~ CONTENT ~~~~~~~~~~~~~~~~~~~~ */

    /** The upload / load progress overlay */
    get loader() { return this.display.loader; }

    /** The content frame */
    get content() { return this.display.content; }

    /** The pan / zoom of the content and annotations, {scale, x, y} with
     *  x, y relative to the size of the board so it can be shared between
     *  screens of different sizes.
     * @param {{scale: number, x: number, y: number}} view */
    set view(view) { this.whiteboard.view = view; }
    get view() { return this.whiteboard.view; }

    /** The aspect ratio (width / height) of the area every user can see,
     *  normally that of the participant's content area. The content is
     *  fitted into an area of this aspect ratio and anything outside of it
     *  is dimmed by the border frame.
     * @param {?number} aspect null fills the content area */
    set viewAspect(aspect) {
        if (!(aspect > 0) || !Number.isFinite(aspect)) aspect = null;
        this._viewAspect = aspect;
        this.contentArea.styles = {"--view-aspect": aspect};
    }
    get viewAspect() {
        return this._viewAspect ?? null;
    }

    /** @param {number} value 1 based pdf page */
    set page(value) { this.display.page = value; }
    get page() { return this.display.page; }

    setRemoteControl(state = {}) {
        const streaming = this.contentType === "stream";
        const {enabled = false, isController = false, isReceiver = false,
            statusCode = "checking", surface} = state;
        this.root.toggleAttribute("remote-control-controller", isController);
        this.whiteboard.disabled = isController;
        this.tools.modeIcon.disabled = isController;
        if (isController && this.tools.annotating) this.tools.annotating = false;
        this.content.setRemoteInput(isController && statusCode === "ready");
        this.remoteControlButton.toggleAttribute("i-hidden", !streaming || this.display.streamUser === this.shareContent?.sdata.me);
        this.remoteControlButton.toggleAttribute("on", enabled);
        this._remoteStatusCode = statusCode;
        this.remoteControlAction.toggleAttribute("i-hidden", !(enabled && isReceiver && surface === "window"));
        this.remoteControlAction.symbol = statusCode === "ready" ? "pause" : "play";
        const copy = remoteControlStatusCopy(statusCode, isReceiver);
        this.remoteControlAction.disabled = copy.busy === true;
        this.remoteControlAction.props = {hint: copy.actionLabel || (statusCode === "ready" ? "Pause control" : "Resume control")};
        this.remoteControlNotice.hidden = !enabled || statusCode === "ready";
        if (enabled && statusCode !== "ready") {
            this.remoteControlNoticeTitle.textContent = copy.title;
            this.remoteControlNoticeDetail.textContent = copy.detail;
        }
    }
    /** True while the file list is shown on top of the widgets.
     * @param {boolean} value */
    set fileListOpen(value) { this.tools.fileListOpen = value; }
    get fileListOpen() { return this.tools.fileListOpen; }

    /** @param {?MediaStream} stream @param {string} user */
    setStream(stream, user) {
        this.display.setStream(stream, user);
    }

    /** @param {?import("./content-display.js").ContentInfo} contentInfo */
    async updateContentInfo(contentInfo) {
        this.root.setAttribute("display-type", contentInfo?.type || "none");
        this.contentType = contentInfo?.type ?? null;
        this.tools.contentType = this.contentType;
        this.fileList.sharedURL = ["pdf", "image"].includes(this.contentType) ? contentInfo.url : null;
        await this.display.updateContentInfo(contentInfo);
    }

    /* ~~~~~~~~~~~~~~~~~~ WINDOW ~~~~~~~~~~~~~~~~~~~~ */

    async open(){
        this._isOpen = true;
        this.shareContent?.session.cursors.updateReferenceArea("fixedAspectArea");
        await this.show();
    }

    async close(){
        this._isOpen = false;
        this.shareContent?.session.cursors.updateReferenceArea("entireScreen");
        // the screen share is kept while getting text from the aac grid
        if (!this._keepShareOnClose) this.shareContent?.endScreenShare();
        // the tools (annotating or sharing) are kept so they are the same
        // when the window is opened again
        await this.hide();
    }

    static get usedStyleSheets() {
        return [
            ...GridIcon.usedStyleSheets,
            relURL("./style.css", import.meta),
            relURL("../../Utilities/Icons/ICSS_Icons/icons.css", import.meta),
            relURL("./ICSS_Icons/icons.css", import.meta)
        ]
    }

    static get fixToolBarWhenOpen() {return true}
}
