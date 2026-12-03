import { SvgPlus } from "../../SvgPlus/4.js";
import { AccessEvent } from "../Buttons/access-buttons.js";
import { GridLayout } from "../GridLayout/grid-icons.js";
import { YouTubePlayer } from "./youtube.js";



class AACYouTubePlayer extends SvgPlus {
    #lastState = 0;

    constructor(id) {
        super("aac-youtube-player");
        this.grid = this.createChild(GridLayout, {}, 4, 5)
        this.player = this.grid.add(new YouTubePlayer(id), [0,2], [0,4]);
        this.player.props = {
            styles: {
                "border": "calc(var(--grid-icon-border) / 2) solid #0000",
                "border-radius": "calc(var(--grid-icon-border-radius) + var(--grid-icon-border) / 2)",
                "overflow": "hidden"
            },
            events: {
                state: this.onStateChanged.bind(this)
            }
        }
        
        const b = {};
        [
            b.close,
            b.rewind,
            b.toggle,
            b.skip,
            b.speaker
        ] = this.grid.addGridIcons([
            {label: "close", symbol: "close", colorTheme: "action", events: {
                "access-click": (e) => this.close(e)
            }},
            {symbol: "rewind", colorTheme: "action", events: {
                "access-click": (e) => this.shift(-10)
            }},
            {symbol: "play", colorTheme: "action", events: {
                "access-click": (e) => this.togglePlayState()
            }},
            {symbol: "skip", colorTheme: "action", events: {
                "access-click": (e) => this.shift(10)
            }},
            {symbol: "speaker", colorTheme: "action", events: {
                "access-click": (e) => this.toggleMuteState()
            }},
        ], 3, 0)
        this.buttons = b;

    }

    close(e) {
        this.player.stopVideo();
        this.dispatchEvent(new AccessEvent("close", e))
    }

    async shift(delta) {
        const [duration, current] = await Promise.all([
            this.player.getDuration(),
            this.player.getCurrentTime()
        ])

        const next = current + delta;
        this.player.seekTo(next);
    }

    togglePlayState() {
        if (this.#lastState == 1) {
            this.player.pauseVideo();
        } else {
            this.player.playVideo();
        }
    }

   async toggleMuteState(bool) {
        if (typeof bool !== "boolean") {
            bool = await this.player.isMuted();
            bool = !bool;
        }
        
        this.buttons.speaker.symbol = bool ? "speaker-off" : "speaker";
        
        await (bool ? this.player.mute() : this.player.unMute())

    }

    onStateChanged(e) {
        const state = e.data;
        this.buttons.toggle.symbol = state == 1 ? "pause" : "play";
        this.#lastState = state;
    }

    async loadVideo(url) {
        const id = YouTubePlayer.getVideoId(url);
        if (!id) throw new Error(`Not a YouTube URL: ${url}`);
        await this.player.loadVideoById(id, 0);
    }
}

export {AACYouTubePlayer}
