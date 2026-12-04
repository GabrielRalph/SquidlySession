import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {remoteControlStatusCopy} from '../src/Features/ShareContent/remote-control-status.js';

test('all protocol reasons map to five user-facing states with a concrete action', () => {
  const codes = ['ready','checking','preparing_window','reconnecting_window','window_not_frontmost',
    'window_obscured','window_selection_pending','window_selection_required','paused_by_sharer',
    'window_binding_unavailable','surface_unmatched','agent_offline','agent_update_required',
    'window_in_use','window_unavailable','window_focus_unavailable','operation_timeout','unknown_reason'];
  const groups = new Set();
  for (const isSharer of [true,false]) for (const code of codes) {
    const copy = remoteControlStatusCopy(code,isSharer);
    groups.add(copy.group);
    assert.ok(copy.title && copy.detail && copy.actionLabel);
    assert.doesNotMatch(copy.detail,/resize/i);
    if (code === 'operation_timeout') assert.equal(copy.busy,false);
  }
  assert.deepEqual([...groups].sort(),['attention','confirmation','connecting','paused','ready']);
  for (const code of ['window_binding_unavailable','surface_unmatched','window_selection_required']) {
    assert.equal(remoteControlStatusCopy(code,true).actionLabel,'Choose window');
  }
  assert.equal(remoteControlStatusCopy('paused_by_sharer',true).actionLabel,'Resume control');
});

test('the real view exposes retry after timeout and selection after binding failure', () => {
  const source = readFileSync(new URL('../src/Features/ShareContentV2/share-content-view.js',import.meta.url),'utf8')
    .replace(/^import[\s\S]*?;\n/gm,'').replace('export class ShareContentView','class ShareContentView')
    .replaceAll('import.meta','({})');
  const Base = class {};
  const View = vm.runInNewContext(source+'\nShareContentView;',{
    SvgPlus:Base,GridLayout:Base,OccupiableWindow:Base,remoteControlStatusCopy});
  const icon = () => ({toggleAttribute() {}});
  const view = Object.assign(Object.create(View.prototype),{
    contentType:'stream',display:{streamUser:'me',content:{setRemoteInput(value) {this.input=value;}}},
    root:icon(),whiteboard:{},tools:{modeIcon:{}},remoteControlButton:icon(),remoteControlAction:icon(),
    remoteControlNotice:{},remoteControlNoticeTitle:{},remoteControlNoticeDetail:{},shareContent:{sdata:{me:'me'}}});
  const update = code => view.setRemoteControl({enabled:true,isReceiver:true,surface:'window',statusCode:code});
  update('reconnecting_window');
  assert.equal(view.remoteControlAction.disabled,true);
  update('operation_timeout');
  assert.equal(view.remoteControlAction.disabled,false);
  assert.equal(view.remoteControlAction.props.hint,'Retry control');
  assert.equal(view.content.input,false);
  update('window_binding_unavailable');
  assert.equal(view.remoteControlAction.props.hint,'Choose window');
  update('ready');
  assert.equal(view.remoteControlNotice.hidden,true);
});
