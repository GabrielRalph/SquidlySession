import test from 'node:test';
import assert from 'node:assert/strict';
import { RemoteAgentClient } from '../src/Features/ShareContent/remote-agent-client.js';

test('identifies each connection, updates changed metadata, and honors menu disconnect', () => {
  const original = globalThis.WebSocket;
  const sockets = [];
  class Socket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    sent = [];
    constructor() { sockets.push(this); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = 3; }
    open() { this.readyState = 1; this.onopen(); }
  }
  globalThis.WebSocket = Socket;
  let tab = 'First tab';
  const client = new RemoteAgentClient({ getSessionInfo: () => ({meeting:'meeting-qa', browser:'Chrome', tab}) });
  try {
    client.connect();
    sockets[0].open();
    assert.deepEqual(sockets[0].sent[0], {type:'session.identify', meeting:'meeting-qa', browser:'Chrome', tab:'First tab'});
    client._identifySession();
    assert.equal(sockets[0].sent.length, 1);
    tab = 'Renamed tab';
    client._identifySession();
    assert.equal(sockets[0].sent[1].tab, tab);
    sockets[0].readyState = 3;
    sockets[0].onclose({code:4000});
    assert.equal(client._wanted, false);
    assert.equal(client._reconnectTimer, 0);
    client.connect();
    sockets[1].open();
    assert.equal(sockets[1].sent[0].type, 'session.identify');
  } finally {
    client.disconnect();
    globalThis.WebSocket = original;
  }
});

function withConfirmationClient(run) {
  const original = globalThis.WebSocket;
  const sockets = [];
  class Socket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    sent = [];
    constructor() { sockets.push(this); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close(code, reason) { this.closeInfo = {code, reason}; this.readyState = 3; }
    open() { this.readyState = 1; this.onopen(); }
    receive(data) { this.onmessage({data: JSON.stringify(data)}); }
  }
  globalThis.WebSocket = Socket;
  const client = new RemoteAgentClient();
  try {
    client.connect();
    sockets[0].open();
    client.matchSurface({surface: 'window', width: 1470, height: 1720});
    run(client, sockets);
  } finally {
    client.disconnect();
    globalThis.WebSocket = original;
  }
}

test('window control waits for native confirmation and then refreshes by selected ID', () => {
  withConfirmationClient((client, [socket]) => {
    assert.equal(socket.sent.some(m => m.type === 'surface.match'), false);
    socket.receive({type: 'screen.info', windowConfirmation: true, continuousWindowControl: true});
    assert.equal(socket.sent.at(-1).type, 'surface.select');
    assert.equal(client.bounds, null);
    client._sendMatch();
    assert.equal(socket.sent.filter(m => m.type === 'surface.select').length, 1);
    socket.receive({type: 'surface.select', ok: true, id: 42, x: 10, y: 20,
      width: 735, height: 860, guardedInput: true, foregroundControl: true, controlAllowed: true});
    assert.equal(client.surfaceId, 42);
    assert.equal(client.statusCode, 'ready');
    client._sendMatch();
    assert.equal(socket.sent.at(-1).type, 'surface.match');
    assert.equal(socket.sent.at(-1).id, 42);
  });
});

test('cancelling native selection never falls back to size matching or auto-reopens', () => {
  withConfirmationClient((client, [socket]) => {
    socket.receive({type: 'screen.info', windowConfirmation: true, continuousWindowControl: true});
    socket.receive({type: 'surface.select', ok: false, pauseReason: 'window_selection_required'});
    client._sendMatch();
    assert.equal(client.bounds, null);
    assert.equal(socket.sent.filter(m => m.type === 'surface.select').length, 1);
    assert.equal(socket.sent.some(m => m.type === 'surface.match'), false);
    client.resumeControl();
    assert.equal(socket.sent.filter(m => m.type === 'surface.select').length, 2);
  });
});

test('old agents are rejected for window control instead of guessing by dimensions', () => {
  withConfirmationClient((client, [socket]) => {
    socket.receive({type: 'screen.info', ok: true});
    assert.equal(client.statusCode, 'agent_update_required');
    assert.equal(socket.sent.some(m => m.type === 'surface.match' || m.type === 'surface.select'), false);
  });
});

test('a new connection requires new local confirmation', () => {
  withConfirmationClient((client, sockets) => {
    const socket = sockets[0];
    socket.receive({type: 'screen.info', windowConfirmation: true, continuousWindowControl: true});
    socket.receive({type: 'surface.select', ok: true, id: 42, x: 10, y: 20,
      width: 735, height: 860, guardedInput: true, foregroundControl: true, controlAllowed: true});
    client.disconnect();
    client.connect();
    sockets[1].open();
    client.matchSurface({surface: 'window', width: 1470, height: 1720});
    sockets[1].receive({type: 'screen.info', windowConfirmation: true, continuousWindowControl: true});
    assert.equal(client.surfaceId, null);
    assert.equal(sockets[1].sent.at(-1).type, 'surface.select');
  });
});

test('intentional disconnect sends a diagnostic close reason to the Agent', () => {
  withConfirmationClient((client, [socket]) => {
    client.disconnect('capture_source_changed');
    assert.equal(socket.closeInfo.code, 1000);
    assert.equal(socket.closeInfo.reason, 'capture_source_changed');
    assert.equal(client._wanted, false);
    assert.equal(client._reconnectTimer, 0);
  });
});

test('unexpected socket close logs its code and reconnect decision', () => {
  const original = console.warn;
  const entries = [];
  console.warn = (...args) => entries.push(args);
  try {
    withConfirmationClient((client, [socket]) => {
      socket.readyState = 3;
      socket.onclose({code: 1006, reason: '', wasClean: false});
      const diagnostic = entries.find(([label]) => label === 'remote-agent connection closed')[1];
      assert.equal(diagnostic.code, 1006);
      assert.equal(diagnostic.wasClean, false);
      assert.equal(diagnostic.reconnectWanted, true);
      assert.ok(client._reconnectTimer);
    });
  } finally {
    console.warn = original;
  }
});

test('window control requires an Agent with continuous target restoration', () => {
  withConfirmationClient((client, [socket]) => {
    socket.receive({type: 'screen.info', windowConfirmation: true, continuousWindowControl: false});
    assert.equal(client.statusCode, 'agent_update_required');
    assert.equal(socket.sent.some(m => m.type === 'surface.select' || m.type === 'surface.match'), false);
  });
});
