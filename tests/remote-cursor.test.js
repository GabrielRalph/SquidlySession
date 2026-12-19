import test from "node:test";
import assert from "node:assert/strict";
import { RemoteAgentClient } from "../src/Features/ShareContent/remote-agent-client.js";
import { remoteCursorStyle } from "../src/Features/ShareContent/remote-control-protocol.js";

test("cursor feedback requires a ready, matching surface and control session", () => {
    const received = [];
    const client = new RemoteAgentClient({
        getSessionInfo: () => ({ controlId: "active" }),
        onCursor: data => received.push(data.shape),
    });
    const send = overrides => client._onMessage(JSON.stringify({
        type: "cursor.shape", controlId: "active", surfaceId: 17, shape: "pointer", ...overrides,
    }));
    send();
    client._onMessage(JSON.stringify({
        type: "surface.match", ok: true, id: 17, guardedInput: true, controlAllowed: true,
        x: 0, y: 0, width: 900, height: 500,
    }));
    send({ surfaceId: 42 });
    send({ controlId: "old" });
    send();
    client._onMessage(JSON.stringify({ type: "surface.pause", ok: true, controlAllowed: false, guardedInput: true,
        x: 0, y: 0, width: 900, height: 500, pauseReason: "paused_by_sharer" }));
    send();
    assert.deepEqual(received, ["pointer"]);
});

test("only three cursor names from the active session can become CSS", () => {
    for (const [shape, expected] of [["arrow", "default"], ["pointer", "pointer"], ["text", "text"],
        ["url(invalid)", null], ["none", null], ["__proto__", null]]) {
        assert.equal(remoteCursorStyle({ controlId: "a", shape }, "a"), expected);
    }
    assert.equal(remoteCursorStyle({ controlId: "old", shape: "text" }, "a"), null);
    assert.equal(remoteCursorStyle(null, "a"), null);
});
