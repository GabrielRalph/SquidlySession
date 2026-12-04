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

function withConfirmationClient(run, opts = {}) {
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
  const client = new RemoteAgentClient(opts);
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

const resumeInfo = {type: 'screen.info', windowConfirmation: true,
  continuousWindowControl: true, windowResume: true};
const selectedWindow = {ok: true, id: 42, x: 10, y: 20, width: 735, height: 860,
  guardedInput: true, foregroundControl: true, controlAllowed: true, resumeToken: 'test-credential'};

function reconnect(client, sockets) {
  const old = sockets.at(-1);
  old.readyState = 3;
  old.onclose({code: 1006, wasClean: false});
  client._clearReconnect();
  client.connect();
  const next = sockets.at(-1);
  next.open();
  next.receive(resumeInfo);
  return next;
}

test('abnormal reconnect restores the confirmed target without replaying input', () => {
  withConfirmationClient((client, sockets) => {
    sockets[0].receive(resumeInfo);
    sockets[0].receive({type: 'surface.select', ...selectedWindow});
    sockets[0].readyState = 3;
    assert.equal(client.send({type: 'mouse.click', x: 1, y: 2}), false);
    const next = reconnect(client, sockets);
    assert.equal(next.sent.at(-1).type, 'surface.resume');
    assert.equal(next.sent.some(m => m.type === 'surface.select'), false);
    next.receive({type: 'surface.resume', ...selectedWindow});
    assert.equal(client.surfaceId, 42);
    assert.equal(client.statusCode, 'ready');
    assert.equal(next.sent.some(m => m.type === 'mouse.click'), false);
  });
});

test('expired resume falls back to one local confirmation', () => {
  withConfirmationClient((client, sockets) => {
    sockets[0].receive(resumeInfo);
    sockets[0].receive({type: 'surface.select', ...selectedWindow});
    const next = reconnect(client, sockets);
    next.receive({type: 'surface.resume', ok: false});
    client._sendMatch();
    assert.equal(next.sent.filter(m => m.type === 'surface.select').length, 1);
    assert.equal(client.bounds, null);
  });
});

test('changed capture or control session cannot resume the previous grant', () => {
  for (const field of ['captureId', 'controlId']) {
    let info = {meeting: 'meeting', captureId: 'capture', controlId: 'control'};
    withConfirmationClient((client, sockets) => {
      sockets[0].receive(resumeInfo);
      sockets[0].receive({type: 'surface.select', ...selectedWindow});
      info = {...info, [field]: 'replacement'};
      const next = reconnect(client, sockets);
      assert.equal(next.sent.some(m => m.type === 'surface.resume'), false);
      assert.equal(next.sent.at(-1).type, 'surface.select');
    }, {getSessionInfo: () => info});
  }
});

test('explicit disconnect discards a valid resume credential', () => {
  withConfirmationClient((client, sockets) => {
    sockets[0].receive(resumeInfo);
    sockets[0].receive({type: 'surface.select', ...selectedWindow});
    client.disconnect('capture_track_ended');
    client.connect();
    sockets[1].open();
    client.matchSurface({surface: 'window', width: 1470, height: 1720});
    sockets[1].receive(resumeInfo);
    assert.equal(sockets[1].sent.at(-1).type, 'surface.select');
    assert.equal(sockets[1].sent.some(m => m.type === 'surface.resume'), false);
  });
});


test('binding failure chooses a new target instead of activating the failed ID', () => {
  withConfirmationClient((client, [socket]) => {
    socket.receive(resumeInfo);
    socket.receive({type: 'surface.select', ...selectedWindow, controlAllowed: false,
      pauseReason: 'window_binding_unavailable'});
    assert.equal(client.surfaceId, 42);
    client.resumeControl();
    assert.equal(socket.sent.at(-1).type, 'surface.select');
    assert.equal(client.surfaceId, null);
    assert.equal(socket.sent.some(m => m.type === 'surface.activate'), false);
  });
});

test('missing activation reply times out and retry uses a fresh confirmation', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  withConfirmationClient((client, sockets) => {
    const socket = sockets[0];
    socket.receive(resumeInfo);
    socket.receive({type: 'surface.select', ...selectedWindow});
    client.resumeControl();
    const lateMessage = socket.onmessage;
    assert.equal(socket.sent.filter(m => m.type === 'surface.activate').length, 1);
    socket.receive({type: 'surface.match', ...selectedWindow});
    assert.equal(client.statusCode, 'preparing_window');
    t.mock.timers.tick(15001);
    assert.equal(client.statusCode, 'operation_timeout');
    assert.equal(client.bounds, null);
    assert.equal(socket.closeInfo.reason, 'control_request_timeout');
    assert.equal(socket.onmessage, null);
    assert.equal(client._presentationAction, null);
    assert.equal(client._wanted, false);
    lateMessage({data: JSON.stringify({type: 'surface.activate', ...selectedWindow})});
    assert.equal(client.statusCode, 'operation_timeout');
    client.resumeControl();
    sockets[1].open();
    sockets[1].receive(resumeInfo);
    assert.equal(sockets[1].sent.at(-1).type, 'surface.select');
    sockets[1].receive({type: 'surface.select', ...selectedWindow});
    assert.equal(client.statusCode, 'ready');
    assert.equal(sockets[1].sent.some(m => m.type.startsWith('mouse.')), false);
  });
});

test('window confirmation has a bounded wait and does not automatically reopen', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  withConfirmationClient((client, sockets) => {
    sockets[0].receive(resumeInfo);
    sockets[0].receive({type: 'surface.select', ok: false, pauseReason: 'window_selection_pending'});
    t.mock.timers.tick(129999);
    assert.equal(client.statusCode, 'window_selection_pending');
    t.mock.timers.tick(2);
    assert.equal(client.statusCode, 'operation_timeout');
    assert.equal(client._selectionRequested, false);
    assert.equal(sockets.length, 1);
  });
});

test('successful manual pause clears its deadline and stays paused', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  withConfirmationClient((client, [socket]) => {
    socket.receive(resumeInfo);
    socket.receive({type: 'surface.select', ...selectedWindow});
    client.pauseControl();
    socket.receive({type: 'surface.pause', ...selectedWindow, controlAllowed: false,
      pauseReason: 'paused_by_sharer'});
    t.mock.timers.tick(15001);
    assert.equal(client.statusCode, 'paused_by_sharer');
    assert.equal(client.bounds, null);
    assert.equal(client._operationTimer, 0);
    assert.equal(client._resumeRequired, true);
  });
});

test('an open socket without Agent capabilities exits checking on timeout', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  withConfirmationClient((client, [socket]) => {
    t.mock.timers.tick(15001);
    assert.equal(client.statusCode, 'operation_timeout');
    assert.equal(socket.onmessage, null);
    assert.equal(client._matchTimer, 0);
  });
});


test('explicit retry during restoration cancels the old transport instead of waiting', () => {
  withConfirmationClient((client, sockets) => {
    const socket = sockets[0];
    socket.receive(resumeInfo);
    socket.receive({type: 'surface.select', ...selectedWindow});
    client.resumeControl();
    assert.equal(client.statusCode, 'preparing_window');
    client.resumeControl();
    assert.equal(socket.closeInfo.reason, 'control_retry');
    assert.equal(socket.onmessage, null);
    assert.equal(sockets.length, 2);
    sockets[1].open();
    sockets[1].receive(resumeInfo);
    assert.equal(sockets[1].sent.at(-1).type, 'surface.select');
  });
});


test('a background ready reply cannot clear a deliberate pause', () => {
  withConfirmationClient((client, [socket]) => {
    socket.receive(resumeInfo);
    socket.receive({type: 'surface.select', ...selectedWindow});
    client.pauseControl();
    socket.receive({type: 'surface.pause', ...selectedWindow, controlAllowed: false,
      pauseReason: 'paused_by_sharer'});
    socket.receive({type: 'surface.match', ...selectedWindow});
    assert.equal(client.statusCode, 'paused_by_sharer');
    assert.equal(client.bounds, null);
    assert.equal(client._resumeRequired, true);
    client.resumeControl();
    socket.receive({type: 'surface.activate', ...selectedWindow});
    assert.equal(client.statusCode, 'ready');
    assert.notEqual(client.bounds, null);
  });
});
