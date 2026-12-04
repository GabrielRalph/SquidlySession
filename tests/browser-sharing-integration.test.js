import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as protocol from '../src/Features/ShareContent/remote-control-protocol.js';

// Exercise the active V2 feature without requiring Firebase, WebRTC or a DOM.
const source = readFileSync(new URL('../src/Features/ShareContentV2/share-content.js', import.meta.url), 'utf8')
  .replace(/^import[\s\S]*?;\n/gm, '')
  .replace('export default class ShareContent', 'class ShareContent');
function setup(pick) {
  const writes = [];
  class Track extends EventTarget {
    kind = 'video';
    stopped = false;
    stop() { this.stopped = true; }
    settings = {displaySurface: 'window', width: 800, height: 600, deviceId: 'capture-1'};
    getSettings() { return {...this.settings}; }
  }
  class Stream {
    tracks = [new Track()];
    getTracks() { return this.tracks; }
    getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
    getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
    addTrack(track) { this.tracks.push(track); }
  }
  class Features { constructor(session, sdata) { Object.assign(this, {session, sdata}); } }
  class ShareContentView {
    root = {};
    contentType = 'stream';
    display = {streamUser: 'me'};
    content = {video: {videoWidth: 800, videoHeight: 600}};
    setStream(stream, user) { this.lastStream = [stream, user]; }
    setRemoteControl(state) { this.control = state; }
  }
  const windows = [];
  const session = {toolBar: {addMenuItems() {}}, openWindow: async name => windows.push(name),
    videoCall: {closePictureInPicture() {}, sendData() {}}};
  const sdata = {me: 'me', set: async (path, value) => writes.push([path, value])};
  const stream = new Stream();
  const context = {Features, ShareContentView, ...protocol, RC_STATUS_KEY: 'status',
    MediaStream: Stream, navigator: {mediaDevices: {getDisplayMedia: options => pick ? pick(options) : Promise.resolve(stream)}},
    AudioContext: class {state = 'running'; createMediaStreamDestination() {return {stream: {getAudioTracks: () => [{kind: 'audio', stop() {}}]}};} close() {}},
    window: {addEventListener() {}, removeEventListener() {}}, console: {warn() {}, log() {}}};
  const Feature = vm.runInNewContext(source + '\nShareContent;', context);
  const feature = new Feature(session, sdata);
  const previous = new Stream();
  feature._shareScreen = {stream: previous, replaceStream(next) {previous.getTracks().forEach(t => t.stop()); this.stream = next;}};
  return {feature, stream, previous, writes, windows};
}

test('V2 captures through browser, retains audio and revokes old control before replacing', async () => {
  const {feature, stream, previous, writes, windows} = setup();
  stream.addTrack({kind: 'audio', stop() {}});
  feature._rcState = {enabled: true, sharer: 'me', controller: 'them'};
  await feature.shareScreen();
  assert.equal(feature._shareScreen.stream, stream);
  assert.equal(previous.getVideoTracks()[0].stopped, true);
  assert.equal(stream.getAudioTracks().length, 1);
  assert.equal(feature._rcState, null);
  assert.equal(writes[0][0], 'remote-control');
  assert.equal(writes.find(([path]) => path === 'content-info')[1].type, 'stream');
  assert.equal(windows.at(-1), 'shareContent');
});

test('cancelled browser picker preserves the previous stream and control', async () => {
  const {feature, previous, writes} = setup(async options => {
    assert.equal(options.audio, true);
    assert.equal(options.surfaceSwitching, 'exclude');
    throw new Error('cancelled');
  });
  const state = {enabled: true};
  feature._rcState = state;
  await feature.shareScreen();
  assert.equal(feature._shareScreen.stream, previous);
  assert.equal(previous.getVideoTracks()[0].stopped, false);
  assert.equal(feature._rcState, state);
  assert.equal(writes.length, 0);
});

test('browser source changes revoke control; old tracks cannot revoke a new share', async () => {
  const {feature, stream, writes} = setup();
  await feature.shareScreen();
  writes.length = 0;
  feature._rcState = {enabled: true};
  stream.getVideoTracks()[0].settings.deviceId = 'capture-2';
  stream.getVideoTracks()[0].dispatchEvent(new Event('configurationchange'));
  assert.equal(feature._rcState, null);
  assert.equal(writes[0][0], 'remote-control');
  feature._shareScreen.stream = {};
  writes.length = 0;
  stream.getVideoTracks()[0].dispatchEvent(new Event('configurationchange'));
  assert.equal(writes.length, 0);
});

test('ending the browser video stops silent audio and clears remote control', async () => {
  const {feature, stream, writes} = setup();
  await feature.shareScreen();
  assert.equal(stream.getAudioTracks().length, 1);
  feature._contentInfo = {type: 'stream', page: 'me'};
  stream.getVideoTracks()[0].onended();
  await Promise.resolve();
  assert.equal(feature._isSharing, false);
  assert.equal(stream.getVideoTracks()[0].stopped, true);
  assert.equal(feature._rcState, null);
  assert.ok(writes.some(([path, value]) => path === 'content-info' && value === null));
});

test('remote control cannot attach to a stale sharer or non-stream content', () => {
  const {feature} = setup();
  feature._applyRemoteControlState({enabled: true, sharer: 'old', controller: 'me'});
  assert.equal(feature._rcState, null);
  assert.equal(feature.contentView.control.enabled, false);
  feature.contentView.contentType = 'pdf';
  feature._applyRemoteControlState({enabled: true, sharer: 'me', controller: 'them'});
  assert.equal(feature._rcState, null);
});

test('editable inputs inside shadow DOM keep their keyboard events', () => {
  const {feature} = setup();
  assert.equal(feature._isEditableTarget({target: {tagName: 'CUSTOM-ELEMENT'}, composedPath: () => [{tagName: 'TEXTAREA'}]}), true);
});

test('V2 control UI disables annotation while controlling and exposes sharer pause/resume', () => {
  const viewSource = readFileSync(new URL('../src/Features/ShareContentV2/share-content-view.js', import.meta.url), 'utf8')
    .replace(/^import[\s\S]*?;\n/gm, '').replace('export class ShareContentView', 'class ShareContentView')
    .replaceAll('import.meta', '({})');
  const Base = class {};
  const View = vm.runInNewContext(viewSource + '\nShareContentView;', {
    SvgPlus: Base, GridLayout: Base, OccupiableWindow: Base,
    remoteControlStatusCopy: () => ({title: 'Paused', detail: 'Resume control'}),
  });
  const icon = () => ({attributes: {}, toggleAttribute(name, value) {this.attributes[name] = value;}});
  const view = Object.assign(Object.create(View.prototype), {
    contentType: 'stream', display: {streamUser: 'them', content: {setRemoteInput(on) {this.input = on;}}},
    root: icon(), whiteboard: {}, tools: {modeIcon: {}, annotating: true},
    remoteControlButton: icon(), remoteControlAction: icon(),
    remoteControlNotice: {}, remoteControlNoticeTitle: {}, remoteControlNoticeDetail: {},
    shareContent: {sdata: {me: 'me'}},
  });
  view.setRemoteControl({enabled: true, isController: true, statusCode: 'ready'});
  assert.equal(view.content.input, true);
  assert.equal(view.whiteboard.disabled, true);
  assert.equal(view.tools.annotating, false);
  view.setRemoteControl({enabled: true, isReceiver: true, surface: 'window', statusCode: 'paused_by_sharer'});
  assert.equal(view.content.input, false);
  assert.equal(view.whiteboard.disabled, false);
  assert.equal(view.remoteControlAction.symbol, 'play');
  assert.equal(view.remoteControlAction.attributes['i-hidden'], false);
  assert.equal(view.remoteControlNotice.hidden, false);
  view.setRemoteControl({enabled: true, isReceiver: true, surface: 'window', statusCode: 'ready'});
  assert.equal(view.remoteControlAction.symbol, 'pause');
});

test('V2 routes a controller click over WebRTC into the browser-matched agent surface', () => {
  const controller = setup().feature;
  const receiver = setup().feature;
  const state = {enabled: true, sharer: 'me', controller: 'them', controlId: 'test-control'};
  const sent = [];
  receiver._rcState = state;
  receiver._rcAgent = {bounds: {x: 10, y: 20, width: 800, height: 600}, surfaceId: 42,
    send: command => {sent.push(command); return true;}};
  controller._rcState = state;
  controller._rcStatus = {...state, code: 'ready'};
  controller._rcPublisher = new protocol.RemoteControlPublisher(payload => receiver._onRemoteRtc(payload));
  controller._rcPublisher.pressed = true;
  controller._onRemoteInput({type: 'pointerup', nx: 0.25, ny: 0.5, button: 'left', clicks: 1});
  assert.equal(sent.length, 1);
  assert.equal(sent[0].surfaceId, 42);
  assert.equal(sent[0].x, 210);
  assert.equal(sent[0].y, 320);
  receiver._rcAgent.bounds = null;
  controller._rcPublisher.pressed = true;
  controller._onRemoteInput({type: 'pointerup', nx: 0.25, ny: 0.5, button: 'left', clicks: 1});
  assert.equal(sent.length, 1);
});

test('same-source resolution and frame-rate changes preserve remote control', async () => {
  const {feature, stream, writes} = setup();
  await feature.shareScreen();
  const state = {enabled: true, sharer: 'me', controller: 'them'};
  feature._rcState = state;
  writes.length = 0;
  const track = stream.getVideoTracks()[0];
  for (const width of [900, 1200, 1470, 1600]) {
    Object.assign(track.settings, {width, height: 1720, frameRate: 15});
    track.dispatchEvent(new Event('configurationchange'));
    assert.equal(feature._rcState, state);
    assert.equal(feature._isSharing, true);
  }
  assert.equal(writes.length, 0);
});

test('configuration changes without browser source identifiers preserve confirmation', async () => {
  const {feature, stream, writes} = setup();
  const track = stream.getVideoTracks()[0];
  delete track.settings.deviceId;
  await feature.shareScreen();
  const state = {enabled: true};
  feature._rcState = state;
  writes.length = 0;
  Object.assign(track.settings, {width: 1470, height: 1720});
  track.dispatchEvent(new Event('configurationchange'));
  assert.equal(feature._rcState, state);
  assert.equal(writes.length, 0);
});

test('a changed capture surface type revokes the previous control authorization', async () => {
  const {feature, stream, writes} = setup();
  await feature.shareScreen();
  feature._rcState = {enabled: true};
  writes.length = 0;
  stream.getVideoTracks()[0].settings.displaySurface = 'monitor';
  stream.getVideoTracks()[0].dispatchEvent(new Event('configurationchange'));
  assert.equal(feature._rcState, null);
  assert.equal(writes[0][0], 'remote-control');
  assert.equal(feature._displaySurface, 'monitor');
});

test('automatic window restoration copy does not ask for repeated manual resume', async () => {
  const {remoteControlStatusCopy} = await import('../src/Features/ShareContent/remote-control-status.js');
  for (const code of ['preparing_window', 'window_obscured', 'window_not_frontmost']) {
    const copy = remoteControlStatusCopy(code, true);
    assert.equal(copy.title, 'Connecting remote control');
    assert.equal(copy.detail.includes('Select Resume'), false);
  }
  assert.match(remoteControlStatusCopy('paused_by_sharer', true).detail, /Select Resume/);
});
