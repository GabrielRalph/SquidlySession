
import { OBBoard, OBButton, OBImage } from "./OpenBoard/openboard.js";
import { GridCard, GridIcon, GridLayout } from "../../Utilities/GridLayout/grid-icons.js";
import { AccessTextarea } from "../../Utilities/Textarea/textarea.js";


import { Debugger, delay, relURL } from "../../Utilities/usefull-funcs.js";
import { AccessEvent } from "../../Utilities/Buttons/access-buttons.js";
import { loadUtterances, speak } from "../../Utilities/text2speach-proxy.js";
import { AACYouTubePlayer } from "../../Utilities/YoutubePlayer/aac-player.js";


const debug = new Debugger(
    "AACBoard",
    "background: #b43113; color: white; padding: 5px; border-radius: 5px;"
);

/** @type {Set<HTMLAudioElement>} */
const SOUNDS_PLAYING = new Set()

/** @type {Object<string, HTMLAudioElement>} */
const SOUND_CACHE = { }
function loadSound(url) {
    const audio =  new Audio(url);
    audio.loop = false;
    audio.load();
    SOUND_CACHE[url] = audio;
}
async function playSound(url) {
    if (!(url in SOUND_CACHE)) loadSound(url);
    const audio = SOUND_CACHE[url];
    SOUNDS_PLAYING.add(audio);

    audio.currentTime = 0;
    await new Promise(r => {
        audio.addEventListener("ended", r, {once: true})
        audio.play()
    })

    SOUNDS_PLAYING.delete(audio);
}
function stopPlayingSounds() {
    for (let audio of SOUNDS_PLAYING) {
        audio.currentTime = audio.duration;
    }
}


class AACClick extends AccessEvent {
    /** @type {OBButton} */
    button = null;

    /** @type {AACButton} */
    element = null
    
    constructor(e, button, element) {
        super("aac-click", e, {
            bubbles: true,
        });
        this.button = button;
        this.element = element;
    }
}

class AACChange extends AccessEvent {
    constructor(e, changes) {
        super("change", e, {
            bubbles: true,
        });
        this.changes = changes;
    }
}

class AACInsert extends AccessEvent {
    constructor(e, text) {
        super("insert", e, {
            bubbles: true,
        });
        this.text = text;
        this.button = e.button;
    }
}

/**
 * @typedef {HTMLElementEventMap & {
 *   "aac-click": AACClick
 * }} AACGridEventMap
 */

/**
 * @typedef {HTMLElementEventMap & {
 *   "aac-click": AACClick,
 *   "change": AACChange,
 *   "insert": AACInsert
 * }} AACBoardEventMap
 */

class AACButton extends GridIcon {
    #button = null; 

    /**
     * @param {string} button_id
     * @param  {OBBoard} board
     * @param {string} group
     */
    constructor(button_id, board, group) {
        const button = board.getButtonByID(button_id);
        const image = board.getImageByID(button.image_id);
        const symbol = image ? image.resolvedURL : null;

        const cardType = button.card_type || (button.load_board ? "folder" : "plain")
        super({
            displayValue: button.label,
            symbol,
            type: cardType,
            colorTheme: "white",
            events: {
                "access-click": (e) => this.dispatchEvent(new AACClick(e, button, this))
            },
        }, group);

        if (image) {
            let aspectRatio = (image.width || 1) / (image.height || 1);
            this.styles = {"--symbol-aspect-ratio": aspectRatio};
        }

        let fontSize = button.font_size || "medium";
        if (fontSize !== "medium") {
            this.setAttribute("font-size", fontSize);
        }

        this.toggleAttribute("bold", button.bold);
        this.toggleAttribute("italic", button.italic);

        if (button.label_at_bottom) {
            this.setAttribute("label-at-bottom", button.label_at_bottom)
        }

        // Load custom sounds if any
        for (let action of button.allActions) {
            if (action.mode === "custom_audio" && action.value) {
                loadSound(action.value[0])
            }
        }

        this.styles = Object.fromEntries(
            Object.entries(button.colorTheme)
                .map(([k, v]) => [`--${k}`, v])
        );
        this.#button = button;
    }

    /** @returns {OBButton} */
    get button() {
        return this.#button
    }
}

/**
 * @fires AACClick
 */
class AACGrid extends GridLayout {
    #board = null;

    /**
     * @param {OBBoard} board
     */
    constructor() {
        super(1,1);
        this.toggleAttribute("aac", true);
        this.toggleAttribute("scale-font", true);
    }

    /**
     * @template {keyof AACGridEventMap} K
     * @param {K} type
     * @param {(this: AACGrid, ev: AACGridEventMap[K]) => any} listener
     * @param {boolean | AddEventListenerOptions} [options]
     */
    addEventListener(type, listener, options) {
        EventTarget.prototype.addEventListener.call(this, type, listener, options);
    }


    /**
     * @param {OBBoard} board
     * @returns {new () => AACButton}
     */
    getAACButtonClass(board) {
        class B extends AACButton { 
            constructor(button_id, group) { super(button_id, board, "aac-"+group); } 
        }
        return B;
    }

    
    /**
     * @override
     */
    onBoardSet() { }


    /**
     * @param {OBBoard} board
     */
    set board(board) { 
        this.innerHTML = "";
        if (board instanceof OBBoard) {
            const {columns, rows} = board.grid;
            this.size = [rows, columns];
            const buttonLocations = board.getButtonLocations().filter(b => b.buttonID !== null);
            const bClass = this.getAACButtonClass(board);
            for (let {rowRange, colRange, buttonID} of buttonLocations) {
                this.add(new bClass(buttonID, rowRange[0]), rowRange, colRange)
            }
            this.#board = board;
        } else {
            this.size = [1, 1];
        }
        this.onBoardSet(board);

    }

    same(board) {
        return this.#board && this.#board.same(board);
    }
}

class AACBoardSetViewer extends GridLayout {
    keepCornerFree = false;
    showSearchButton = true;

    #history = [];
    #renderedBoardID = null;
    #boardCache = {};

    #openYouTubeLink = null;


    /** @type {GridLayout} */
    #rootGrid = null;

    /** @type {GridLayout} */
    #controlsGrid = null;

    /** @type {GridIcon} */
    #closeButton = null;
    #backspaceButton = null;
    #searchButton = null;

    /** @type {AccessTextarea} */
    #textArea = null;
    #loaderOverlay = null;
    #textAreaCard = null;

    #board = null;
    #holdBoard = null;
    #manager = null;

    
    constructor() {
        super(2,2);
        this.#loaderOverlay = this.createChild("div", { 
            class: "loader-overlay",
         });
        this.events = {
            "aac-click": this.#onButtonClick.bind(this)
        }
       
        // Override the computeIconBorderRadiusAndWidth method for the root grid.
        this.#controlsGrid = new GridLayout(1, 5);
        this.#closeButton = this.#controlsGrid.addGridIcon({
            symbol: "home",
            colorTheme: "action",
            events: {"access-click": (e) => {
                if (this.#history.length <= 1) {
                    this?.onClose?.(e);
                } else {
                    this.gotoBoard(this.#manager.rootBoardID)
                }
            }},
            accessGroup: "apps",
        });

        this.#backspaceButton = this.#controlsGrid.addGridIcon({
            symbol: "backspace",
            colorTheme: "action",
            events: {"access-click": (e) => this.#ACTION_SET.delete_word.call(this, e)},
            accessGroup: "apps",
        });

        this.#searchButton = this.#controlsGrid.addGridIcon({
            colorTheme: "action",
            symbol: "search",
            events: {"access-click": (e) => this?.onSearch?.(e)},
        })
    
        this.#textAreaCard = this.#controlsGrid.createChild(GridCard, {
            events: {"access-click": (e) => this.#ACTION_SET.speak.call(this, e)}
        }, "access-button", "plain", "textarea");
        this.#textArea = this.#textAreaCard.content.createChild(AccessTextarea, {});

        this.youtubePlayer = this.createChild(AACYouTubePlayer, {
            events: {
                "close": (e) => {
                    e.waitFor(this.closeYouTube())
                    this.#onStateChange(e, "videoPlayer")
                },
                // play / pause, skip / rewind, mute / unmute
                "video-change": (e) => {
                    this.#onStateChange(e, "videoState")
                }
            }
        });
    }

    async closeYouTube() {
        if (this.#openYouTubeLink !== null) {
            this.youtubePlayer.player.stopVideo();
        }
        this.#openYouTubeLink = null;
        this.youtubePlayer.toggleAttribute("open", false)
        await delay(500)
    }

    async openYouTube(id) {
        // Avoid restarting the video when the same state is
        // received again (e.g. echoed back from the session data)
        if (this.#openYouTubeLink !== id) {
            this.#openYouTubeLink = id;
            this.youtubePlayer.loadVideo(id);
        }
        this.youtubePlayer.toggleAttribute("open", true)
        await delay(500);
    }

    desiredRows = 2;
    topCols = 5;

    #closeSymbol = "close";

    /** The symbol of the close button when on the root board (on other
     *  boards it shows "home" and returns to the root board).
     * @param {string} symbol */
    set closeSymbol(symbol) {
        this.#closeSymbol = symbol || "close";
        this.#updateCloseSymbol();
    }
    get closeSymbol() {
        return this.#closeSymbol;
    }

    #updateCloseSymbol() {
        this.#closeButton.symbol = this.#history.length > 1 ? "home" : this.#closeSymbol;
    }

    computeIconBorderRadiusAndWidth() {
        let rows = Math.max(this.desiredRows || this.size[0], this.minRowsForBorderRadius)
        let desiredBR = (this.clientHeight / rows) * this.borderRadiusToCellHeightRatio;
        let width = this.clientWidth;
        let borderWidth = Math.min(Math.max(2, Math.ceil(this.clientWidth / 225)), 4);
        let cellWidth = (width - (this.topCols - 1) * 2 * borderWidth) / this.topCols;
        desiredBR = Math.min(desiredBR, cellWidth / 2);
        return [
            desiredBR,
            borderWidth
        ]
    }

    /**
     * @template {keyof AACBoardEventMap} K
     * @param {K} type
     * @param {(this: AACBoard, ev: AACBoardEventMap[K]) => any} listener
     * @param {boolean | AddEventListenerOptions} [options]
     */
    addEventListener(type, listener, options) {
        EventTarget.prototype.addEventListener.call(this, type, listener, options);
    }

    /**
     * @param {AACClick} e
     */
    #runActions(e, actions, button) {
        let proms = []
        for (const action of actions) {
            if (action.mode in this.#ACTION_SET) {
                debug.log("action " + action.mode, action.value, this.historyString);
                const prom = this.#ACTION_SET[action.mode].call(this, e, action.value, button);
                if (prom instanceof Promise) {
                    proms.push(prom);
                }
            }
        }
        return Promise.all(proms);
    }

    /**
     * @param {AACClick} e
     */
    async #onButtonClick(e) {
        const {element, button} = e;
        const {load_board, allActions} = button;
        stopPlayingSounds();
        debug.logStart("button click", button.id, button)
        let gotoProm = null;
        if (load_board) {
            const id = load_board.id;
            gotoProm = this.gotoBoard(id, e);
            debug.log("gotoBoard", id, this.historyString);
        }
        let actionPorm = this.#runActions(e, allActions, button);
        debug.logEnd();
        await e.waitFor(Promise.all([gotoProm, actionPorm]));
    }

    #onStateChange(e, ...changes) {
        this.dispatchEvent(new AACChange(e, changes));
    }

    /**
     * @param {OBBoard<OBButton>} board
     */
    async #loadBoardUtterances(board) {
        const utterances = board.buttons.map(button => button.utterance);
        await loadUtterances(utterances);
    }

    async #getBoardGrid(id) {
        let board = id;
        if (typeof id === "string") {

            if (!this.#manager.hasBoard(id)) {
                this.toggleAttribute("loading", true)
            }
            board = await this.#manager.getBoard(id);
            this.toggleAttribute("loading", false);
        }
        if (!(board instanceof OBBoard)) {
            console.warn("Invalid board:", board, id);
        }

        // Retrieve the grid for the current board from the cache,
        // or create a new one if it doesn't exist.
        let grid;
        if (board.id in this.#boardCache && this.#boardCache[board.id].same(board)) {
            // debug.log("Cache hit for board:", board.id);
            grid = this.#boardCache[board.id];
        } else {
            grid = new AACGrid();
            grid.board = board;
            this.#boardCache[board.id] = grid;
        }
        return [board, grid];
    }

    /**
     * @param  {OBBoard|string} board
     */
    async #setBoard(id) {
        const [board, grid] = await this.#getBoardGrid(id);
        if (this.#renderedBoardID !== board.id) {
            let {columns, rows} = board.grid;

            // The desired number of rows for the root grid is set 
            // based on the board's grid.
            this.desiredRows = rows; 

            // The actual number of rows for the root grid 
            // is adjusted to ensure a minimum size for the top
            // controls area (i.e. 1/4 of the screen height)
            rows = Math.max(rows + 1, 4);
            columns = Math.max(columns);

            // Compute the number of lines for the textarea 
            // based on the number of rows in the board's grid.
            // 1 - 3: 4 lines
            // 4 - 6: 3 lines
            // 7 and above: 2 lines
            let lines = rows == 4 ? 4 : (rows < 8 ? 3 : 2);
            this.#controlsGrid.style.setProperty("--lines", lines);

            // Clear the root grid and set its size based 
            // on the computed rows and columns.
            // (the YouTube player is kept mounted, re-attaching its iframe would reload it)
            for (const child of [...this.children]) {
                if (child !== this.#loaderOverlay && child !== this.youtubePlayer) child.remove();
            }
            this.size = [rows, columns];

            // Determine if the search button and backspace 
            // should take up half a button's width.
            let halfButton = columns < 8 && this.showSearchButton;

            // Compute the total number of columns for the controls area.
            let cc = Math.max(columns, 5);
            cc *= (halfButton ? 2 : 1)
            this.topCols = cc;
            
            // Set the size of the controls 
            // grid based on the computed columns.
            this.#controlsGrid.size = [1, cc];

            // Add the controls grid to the root grid.
            this.add(this.#controlsGrid, 0, [0, columns-1]);

            // Add the close button to the controls grid.
            this.#controlsGrid.add(this.#closeButton, 0, [0, this.showSearchButton?1:0]);

            // Add the backspace and search buttons if it 
            // is enabled.
            let end = cc - 3;
            this.#updateCloseSymbol();
            if (this.showSearchButton) {
                this.#controlsGrid.add(this.#backspaceButton, 0, cc-1);
                this.#controlsGrid.add(this.#searchButton, 0, cc-2);
            } else {
                this.#controlsGrid.add(this.#backspaceButton, 0, cc-1);
                end = cc - 2;
            }   
            // Add the text area card to the controls grid.
            this.#controlsGrid.add(this.#textAreaCard, 0, [this.showSearchButton?2:1, end]);
            
            // Load the utterances for the current board.
            this.#loadBoardUtterances(board);
            
            // Add the board grid to the root grid and update the rendered board ID.
            this.add(grid, [1, rows-1], [0, columns-1]);
            this.#renderedBoardID = board.id;

            // Force the root grid to resize and update the text area's caret position.
            this.forceResize();

            await delay(); // Wait for a new animation frame
            this.#textArea.updateCaretPosition(true);

            // Wait for a short delay before continuing.
            await delay(200)
        }
    }

    get historyString() {
        const holdBoard = this.#holdBoard || this.#manager.rootBoardID;
        let historyStr = this.#history.map(id => id === holdBoard ? `[${id}]` : id).join(" -> ");
        return historyStr;
    }

    /**
     * @typedef {(this: AACBoard, e: Event, ...args: any[]) => boolean} ActionHandler
     * @type {Object.<string, ActionHandler>}
     */
    #ACTION_SET = {
        space(e) {
            this.#textArea.insert(" ");
            this.#onStateChange(e, "text", "caretPosition");
        },

        return(e) {
            debug.log("return", this.historyString);
            return this.gotoBoard(null, e);
        },

        home(e) {
            debug.log("home", this.historyString);
            return this.gotoBoard(this.#manager.rootBoardID, e);
        },

        back(e) {
            debug.log("back", this.historyString);
            return this.goBack(e);
        },

        /**  @this {AACBoard} */
        clear(e) {
            this.#textArea.clear();
            this.#onStateChange(e, "text", "caretPosition");

        },

        delete_word(e) {
            this.#textArea.deleteWord();
            this.#onStateChange(e, "text", "caretPosition");
        },

        /**  @this {AACBoard} */
        backspace(e) {
            this.#textArea.backspace();
            this.#onStateChange(e, "text", "caretPosition");
        },

        hold(e) {
            this.#ACTION_SET.hold_page.call(this, e);
        },

        hold_page(e) {
            this.#holdBoard = this.currentBoardID;
            this.#onStateChange(e, "holdBoard");
        },

        append_text(e, s, button) {
            s = s || button.label || "";
            this.#textArea.insert(s);
            this.#onStateChange(e, "text", "caretPosition");
        },

        insert_text(e, s, button) {
            s = s || button.label || "";

            let charBeforeCursor = this.#textArea.valueUpToCaret;
            let charAfterCursor = this.#textArea.valueAfterCaret;
            if (charBeforeCursor.length > 0 && !charBeforeCursor.endsWith(" ")) {
                s = " " + s;
            } 
            if (charAfterCursor.length > 0 && !charAfterCursor.startsWith(" ")) {
                s = s + " ";
            }
            this.#textArea.insert(s);
            this.dispatchEvent(new AACInsert(e, s));
            this.#onStateChange(e, "text", "caretPosition");

            speak(button.utterance);
        },

        cursor_left(e) {
            this.#textArea.moveCaret(-1);
            this.#onStateChange(e, "caretPosition");
        },

        /**  @this {AACBoard} */
        cursor_right(e) {
            this.#textArea.moveCaret(1);
            this.#onStateChange(e, "caretPosition");
        },

        /**  @this {AACBoard} */
        cursor_down(e) {
            this.#textArea.moveCaretVertically(1);
            this.#onStateChange(e, "caretPosition");
        },

        /**  @this {AACBoard} */
        cursor_up(e) {
            this.#textArea.moveCaretVertically(-1);
            this.#onStateChange(e, "caretPosition");
        },

        speak(e) {
            const utterances = [this.#textArea.value];
            loadUtterances(utterances);
            for (let utterance of utterances) {
                speak(utterance);
            }
        },

        open_youtube(e, value) {
            if (value) {
                e.waitFor(this.openYouTube(value[0]))
                this.#onStateChange(e, "videoPlayer")
            }
        },

        custom_audio(e, value) {
            if (value) this.playSound(value[0])
        },

        speak_last_word(e) {
            const {valueUpToCaret, valueAfterCaret} = this.#textArea;
            if (valueUpToCaret && valueUpToCaret.length > 0) {
                let word = valueUpToCaret.trim().split(" ").pop()

                // Account for case where caret is in the middle of a word
                if (
                    valueAfterCaret 
                    && valueAfterCaret.length > 0 
                    && valueAfterCaret[0] !== " "
                    && valueUpToCaret[valueUpToCaret.length - 1] !== " "
                ) { word += valueAfterCaret.split(" ")[0]; }

                if (word.length > 0) {
                    loadUtterances([word]);
                    speak(word);
                }
            }
        }
    }

    /**
     * Plays a sound, if broadcast is true the onPlaySound callback is
     * called so the sound can be sent to the other user in the session.
     * @param {string} url
     * @param {boolean} [broadcast=true]
     */
    async playSound(url, broadcast = true) {
        if (typeof url !== "string" || url.length == 0) return;
        if (broadcast) this.onPlaySound?.(url);
        await playSound(url);
    }

    /** Stops any sounds currently playing. */
    stopPlayingSounds() {
        stopPlayingSounds();
    }

    get history() {
        return [...this.#history];
    }

    get currentBoardID() {
        return this.#history[this.#history.length - 1] || this.#manager.rootBoardID;
    }

    get state() {
        return {
            text: this.#textArea.value,
            history: [...this.#history],
            holdBoard: this.#holdBoard,
            caretPosition: this.#textArea.caret || 0,
            videoPlayer: this.#openYouTubeLink,
            videoState: this.youtubePlayer.state
        }
    }
    set state(state) {
        state = typeof state !== "object" || state === null ? {} : state;

        if (state.text !== undefined) {
            this.#textArea.value = state.text;
        }

        if (Array.isArray(state.history)) {
            this.#history = state.history;
            this.#setBoard(this.currentBoardID);
        } 
        if (state.holdBoard !== undefined) {
            this.#holdBoard = state.holdBoard;
        }
        // must be set after the text, as setting the text moves the caret to the end
        if (typeof state.caretPosition === "number") {
            const length = this.#textArea.value.length;
            this.#textArea.caret = Math.max(0, Math.min(length, state.caretPosition));
        }
        if (state.videoPlayer) {
            // opens (and loads) the video first so the video state,
            // which is ignored if it is for another video, can be applied
            this.openYouTube(state.videoPlayer);
            if (state.videoState) this.youtubePlayer.state = state.videoState;
        } else {
            this.closeYouTube();
        }
    }

    set manager(manager) {
        this.#manager = manager;
        this.#history = [manager.rootBoardID];
        this.#holdBoard = null;
        this.#textArea.value = "";
        this.#boardCache = {};
        this.closeYouTube();
        this.#setBoard(manager.rootBoardID);
    }
    get manager() {
        return this.#manager;
    }

    get text() {
        return this.#textArea.value;
    }

    /**
     * @param {string} boardID
     * @param {Event} e
     * @return {Promise} Resolves when the board transition is complete
     */
    async gotoBoard(boardID, e) {
        let transistionPromise = null;
        if (this.#manager) {
            const homeID = this.#manager.rootBoardID;
            
            if (!boardID || typeof boardID !== "string") {
                boardID = this.#holdBoard || homeID;
            }

            transistionPromise = this.#setBoard(boardID);
            if (boardID === homeID) {
                this.#history = [homeID];
                this.#holdBoard = null;
            } else  {
                let i = this.#history.indexOf(boardID);
                if (i === -1) {
                    this.#history.push(boardID);
                } else {
                    this.#history = this.#history.slice(0, i + 1);
                }
            }

            this.#onStateChange(e, "history", "holdBoard");
        } else {
            console.warn("No board manager set");
        }

        return transistionPromise;
    }

    /**
     * Go back to the last board, clears hold page if the current board is held.
     * @param {Event} e 
     */
    goBack(e) {
        const currentBoard = this.#history[this.#history.length - 1];
        const lastBoard = this.#history[this.#history.length - 2];
        if (currentBoard == this.#holdBoard) {
            this.#holdBoard = null;
        }
        return this.gotoBoard(lastBoard, e);
    }
    
    static get usedStyleSheets() {
        return [
            // the general icons, so other features can set icons such as
            // the close icon (see AACFeature.getText)
            relURL("../../Utilities/Icons/ICSS_Icons/icons.css", import.meta),
            relURL("./icons.css", import.meta),
            relURL("./aac-style.css", import.meta),
            ...GridIcon.usedStyleSheets,
            ...AccessTextarea.usedStyleSheets,
        ];
    }
}

export { AACBoardSetViewer, AACGrid, AACButton, AACClick, AACChange, AACInsert }
