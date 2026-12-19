import test from "node:test";
import assert from "node:assert/strict";
import { RemoteControlPublisher, toAgentCommand, parseStreamPayload } from "../src/Features/ShareContent/remote-control-protocol.js";

const point = nx => ({ nx, ny: 0.5 });

function setup(t, mode) {
    const sent = [];
    const frames = new Map();
    let id = 0;
    globalThis.requestAnimationFrame = fn => { frames.set(++id, fn); return id; };
    globalThis.cancelAnimationFrame = key => frames.delete(key);
    t.after(() => {
        delete globalThis.requestAnimationFrame;
        delete globalThis.cancelAnimationFrame;
    });
    const pub = new RemoteControlPublisher(raw => {
        const command = toAgentCommand(parseStreamPayload(raw));
        sent.push({ ...command, kind: command.type.replace(/^mouse\./, "") });
    }, mode);
    const tick = time => {
        const callbacks = [...frames.values()];
        frames.clear();
        callbacks.forEach(fn => fn(time));
    };
    return { pub, tick, sent, frames };
}

test("limited sends the latest point at 15 Hz including the trailing point", t => {
    const { pub, tick, sent, frames } = setup(t, "limited");
    pub.queueMove(point(0.1)); tick(0);
    pub.queueMove(point(0.2)); tick(16);
    pub.queueMove(point(0.3)); tick(64);
    assert.deepEqual(sent.map(p => p.nx), [0.1]);
    tick(80);
    assert.deepEqual(sent.map(p => p.nx), [0.1, 0.3]);
    pub.queueMove(point(0.3)); tick(160);
    assert.equal(frames.size, 0);
    assert.equal(sent.length, 2);
});

test("baseline samples every frame and off cancels queued motion immediately", t => {
    const { pub, tick, sent } = setup(t, "baseline");
    pub.queueMove(point(0.1)); tick(0);
    pub.queueMove(point(0.2)); tick(8);
    pub.queueMove(point(0.3));
    pub.setMoveMode("off"); tick(16);
    pub.queueMove(point(0.4)); tick(500);
    assert.deepEqual(sent.map(p => p.nx), [0.1, 0.2]);
});

test("off keeps clicks, scrolling, keys and full-rate drag samples", t => {
    const { pub, tick, sent } = setup(t, "off");
    pub.queueMove(point(0.1)); tick(0);
    pub.emitClick(point(0.2), "right", 2);
    pub.emitScroll(point(0.3), 0, 2); tick(10);
    pub.emitKey("key.down", {code: "KeyA", key: "a"});
    pub.pressed = true;
    pub.queueMove(point(0.4)); tick(20);
    pub.emitButton(point(0.4), "down", "left");
    pub.sentButtonDown = true;
    pub.queueMove(point(0.5)); tick(30);
    pub.queueMove(point(0.6)); tick(40);
    pub.emitButton(point(0.7), "up", "left");
    assert.deepEqual(sent.map(p => p.kind), ["click", "scroll", "key.down", "down", "move", "move", "up"]);
    assert.deepEqual(sent.slice(3).map(p => p.nx), [0.4, 0.5, 0.6, 0.7]);
});

test("click, scroll and stop discard unsent hover positions", t => {
    const { pub, tick, sent } = setup(t, "limited");
    pub.queueMove(point(0.1)); tick(0);
    pub.queueMove(point(0.2)); tick(10);
    pub.emitClick(point(0.3), "left"); tick(100);
    pub.queueMove(point(0.4));
    pub.emitScroll(point(0.5), 1, 0); tick(200);
    pub.queueMove(point(0.6)); pub.stop(); tick(300);
    assert.deepEqual(sent.map(p => p.nx), [0.1, 0.3, 0.5]);
});

test("settle sends exactly one final position after 80 ms of inactivity", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { pub, tick, sent } = setup(t, "settle");
    for (let i = 0; i < 100; i++) {
        pub.queueMove(point(i / 100));
        tick(i * 10);
        t.mock.timers.tick(10);
    }
    t.mock.timers.tick(69);
    assert.equal(sent.length, 0);
    t.mock.timers.tick(1);
    assert.deepEqual(sent.map(p => p.nx), [0.99]);
    t.mock.timers.tick(500);
    assert.equal(sent.length, 1);
    pub.queueMove(point(0.6));
    t.mock.timers.tick(80);
    assert.deepEqual(sent.map(p => p.nx), [0.99, 0.6]);
});

test("settle never replays hover after an action, cancellation or mode switch", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { pub, tick, sent } = setup(t, "baseline");
    pub.queueMove(point(0.1));
    pub.setMoveMode("settle");
    for (const interrupt of [
        () => pub.emitClick(point(0.2), "left"),
        () => pub.emitScroll(point(0.3), 0, 1),
        () => pub.cancelSettle(),
        () => pub.stop(),
        () => pub.setMoveMode("limited"),
    ]) {
        pub.queueMove(point(0.9));
        t.mock.timers.tick(79);
        interrupt();
        tick(100);
        t.mock.timers.tick(100);
    }
    assert.deepEqual(sent.map(p => p.kind), ["click", "scroll"]);
});

test("settle cancels on press and sends drag positions without waiting", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { pub, tick, sent } = setup(t, "settle");
    pub.queueMove(point(0.1));
    pub.pressed = true;
    pub.queueMove(point(0.2));
    t.mock.timers.tick(100);
    pub.emitButton(point(0.2), "down", "left");
    pub.sentButtonDown = true;
    pub.queueMove(point(0.4)); tick(10);
    pub.queueMove(point(0.5)); tick(20);
    assert.deepEqual(sent.map(p => p.nx), [0.2, 0.4, 0.5]);
    pub.emitButton(point(0.6), "up", "left");
    t.mock.timers.tick(100);
    assert.deepEqual(sent.map(p => p.kind), ["down", "move", "move", "up"]);
});
