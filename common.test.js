const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadCommonInSandbox() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'common.js'), 'utf8');
  const windowObj = {
    location: { protocol: 'https:', host: 'example.com' }
  };
  const sandbox = {
    window: windowObj,
    document: {},
    fetch: async () => ({ ok: false }),
    MediaRecorder: undefined,
    console
  };
  vm.runInNewContext(code, sandbox);
  return windowObj.SmartCCTV;
}

test('common.js: buildWsUrl, formatDuration, and ChunkedDataMessenger reassembly', () => {
  const SmartCCTV = loadCommonInSandbox();

  assert.equal(SmartCCTV.buildWsUrl(), 'wss://example.com/ws');
  assert.equal(SmartCCTV.formatDuration(0), '00:00');
  assert.equal(SmartCCTV.formatDuration(75), '01:15');

  const received = [];
  const receiver = new SmartCCTV.ChunkedDataMessenger((msg) => {
    received.push(msg);
  });
  const sender = new SmartCCTV.ChunkedDataMessenger(() => {});

  const fakeChannel = {
    readyState: 'open',
    sentFrames: [],
    send(str) {
      this.sentFrames.push(str);
      receiver.handleIncoming(str);
    }
  };

  // Small payload sent in 1 frame
  sender.send(fakeChannel, { type: 'ping', value: 42 });
  assert.equal(fakeChannel.sentFrames.length, 1);
  assert.equal(received[0].type, 'ping');
  assert.equal(received[0].value, 42);

  // Large 45KB payload chunked and reassembled accurately
  const largeDataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(45000);
  sender.send(fakeChannel, { type: 'remote-photo', dataUrl: largeDataUrl });
  assert.ok(fakeChannel.sentFrames.length > 3, 'Expected multi-chunk transmission');
  assert.equal(received.length, 2);
  assert.equal(received[1].type, 'remote-photo');
  assert.equal(received[1].dataUrl, largeDataUrl);
});
