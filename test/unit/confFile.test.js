'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { format } = require('node:util');
const confFile = require('../../confFile');
const { pbaasRoot, pbaas } = require('../../setup');
const { VETHIDHEXREVERSED } = require('../../constants');

function tempConfig(t) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-config-'));
    const prevHome = global.HOME;
    global.HOME = home;
    t.mock.method(os, 'homedir', () => home);
    t.after(() => {
        global.HOME = prevHome;
        fs.rmSync(home, { recursive: true, force: true });
    });
    const platform = os.platform();
    const id = VETHIDHEXREVERSED.VRSC;
    const support = platform === 'darwin' ? 'Library/Application Support' : '';
    return path.join(home, support, pbaasRoot.VRSC[platform], pbaas[id][platform], id + '.conf');
}

test('first-run configuration protects generated credentials and keeps them out of logs', (t) => {
    const filename = tempConfig(t);
    const log = t.mock.method(console, 'log', () => {});
    confFile.loadConfFile('VRSC');
    const { rpcuser, rpcpassword } = confFile.loadConfFile('VRSC');
    const output = log.mock.calls.map(call => format(...call.arguments)).join('\n');
    for (const secret of [rpcuser, rpcpassword]) {
        assert.ok(secret);
        assert.equal(output.includes(secret), false);
    }
    if (os.platform() !== 'win32') {
        assert.equal(fs.statSync(filename).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.dirname(filename)).mode & 0o777, 0o700);
    }
});

test('configuration updates preserve unrelated lines, blank settings, and literal credential values', (t) => {
    const filename = tempConfig(t);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    for (const newline of ['\n', '\r\n']) {
        const existing = ['# local settings', 'rpcuser=', 'rpcpassword=p#;=p', 'custom=yes',
            'rpchost=localhost', 'ethnode=wss://old.example', ''].join(newline);
        fs.writeFileSync(filename, existing);
        assert.equal(confFile.loadConfFile('VRSC').rpcuser, '');
        confFile.set_conf_values('VRSC', { rpchost: '127.0.0.1' });
        confFile.set_conf(null, 'wss://new.example', null, 'VRSC');
        assert.equal(fs.readFileSync(filename, 'utf8'),
            existing.replace('localhost', '127.0.0.1').replace('wss://old.example', 'wss://new.example'));
        assert.equal(confFile.loadConfFile('VRSC').rpcpassword, 'p#;=p');
    }
});
