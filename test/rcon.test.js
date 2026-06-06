'use strict';

const dgram = require('node:dgram');
const { Rcon, RconError } = require('../src/rcon');

// ════════════════════════════════════════════════════════════════════
//  Test Helpers
// ════════════════════════════════════════════════════════════════════

/**
 * Create a mock Q3 RCON server on a random ephemeral port.
 * Always binds to 127.0.0.1:0 to avoid port conflicts in parallel runs.
 */
function createMockServer(handler) {
    return new Promise((resolve) => {
        const server = dgram.createSocket('udp4');
        server.on('message', (msg, rinfo) => handler(msg, rinfo, server));
        server.bind(0, '127.0.0.1', () => {
            resolve({ server, port: server.address().port });
        });
    });
}

/** Build a Q3 RCON response packet: 0xFF×4 + "print\n" + body */
function buildResponse(body) {
    const header = Buffer.from([0xFF, 0xFF, 0xFF, 0xFF]);
    const type = Buffer.from('print\n');
    const bodyBuf = Buffer.from(body, 'ascii');
    return Buffer.concat([header, type, bodyBuf]);
}

/** Close a dgram server safely. */
function closeServer(server) {
    return new Promise(resolve => server.close(resolve));
}

// ── Realistic server data (resembles CoD2 1.3 output, no real creds) ──

const MOCK_STATUS_RESPONSE =
    'map: mp_toujane\n' +
    'num score ping guid   name            lastmsg address               qport rate\n' +
    '--- ----- ---- ------ --------------- ------- --------------------- ----- -----\n' +
    '  0     5   42 100001 ^1Ver^7indra          0 192.168.1.10:28960    12345 25000\n' +
    '  1    12   38 100002 ^2[VR]^7Player2       0 192.168.1.11:28960    12346 25000\n' +
    '  2     3   55 100003 ^3FragMaster          0 192.168.1.12:28960    12347 25000\n';

const MOCK_SERVERINFO_RESPONSE =
    '\\gamename\\Call of Duty 2' +
    '\\mapname\\mp_toujane' +
    '\\sv_maxclients\\24' +
    '\\sv_privateClients\\2' +
    '\\protocol\\118' +
    '\\shortversion\\1.3' +
    '\\g_gametype\\sd' +
    '\\sv_hostname\\^1Verindra ^7Mod ^2Server' +
    '\\mod\\verindra\\version\\1.0.0\n';

const MOCK_DVAR_RESPONSE = '"g_gametype" is: "sd" default: "dm"\nDomain is any text\n';

// Large multi-fragment status (simulates a full 24-player server)
const MOCK_LARGE_STATUS_HEADER = 'map: mp_burgundy\nnum score ping guid   name            lastmsg address               qport rate\n--- ----- ---- ------ --------------- ------- --------------------- ----- -----\n';
const MOCK_PLAYER_LINE = (i) =>
    `  ${String(i).padStart(1)}    ${(i * 3) % 40}   ${30 + (i * 7) % 60} ${200000 + i} ^${i % 8}Player_${String(i).padStart(2, '0')}        0 10.0.0.${i}:28960    ${10000 + i} 25000\n`;

function buildLargeStatus(playerCount) {
    let body = MOCK_LARGE_STATUS_HEADER;
    for (let i = 0; i < playerCount; i++) {
        body += MOCK_PLAYER_LINE(i);
    }
    return body;
}

// ════════════════════════════════════════════════════════════════════
//  RconError
// ════════════════════════════════════════════════════════════════════

describe('RconError', () => {
    test('is an instance of Error', () => {
        const err = new RconError('test', 'ECODE');
        expect(err).toBeInstanceOf(Error);
        expect(err).toBeInstanceOf(RconError);
    });

    test('has name, message, and code properties', () => {
        const err = new RconError('something failed', 'ETIMEOUT');
        expect(err.name).toBe('RconError');
        expect(err.message).toBe('something failed');
        expect(err.code).toBe('ETIMEOUT');
    });

    test('has a clean stack trace', () => {
        const err = new RconError('test', 'EINVAL');
        expect(err.stack).toBeDefined();
        expect(err.stack).toContain('RconError');
        expect(err.stack).toContain('test');
    });

    test('can be caught with instanceof in try/catch', () => {
        let caught = null;
        try {
            throw new RconError('fail', 'ESOCKET');
        } catch (e) {
            caught = e;
        }
        expect(caught).toBeInstanceOf(RconError);
        expect(caught.code).toBe('ESOCKET');
    });

    test('serializes to string correctly', () => {
        const err = new RconError('connection refused', 'ESOCKET');
        expect(String(err)).toBe('RconError: connection refused');
    });
});

// ════════════════════════════════════════════════════════════════════
//  Constructor Validation
// ════════════════════════════════════════════════════════════════════

describe('Rcon — constructor', () => {
    test('throws EINVAL on null/undefined/string options', () => {
        expect(() => new Rcon()).toThrow(RconError);
        expect(() => new Rcon(null)).toThrow(RconError);
        expect(() => new Rcon('string')).toThrow(RconError);
        expect(() => new Rcon(42)).toThrow(RconError);
    });

    test('throws EINVAL on missing or empty address', () => {
        expect(() => new Rcon({ password: 'test' })).toThrow(RconError);
        expect(() => new Rcon({ address: '', password: 'test' })).toThrow(RconError);
        expect(() => new Rcon({ address: 123, password: 'test' })).toThrow(RconError);
    });

    test('throws EINVAL on missing or empty password', () => {
        expect(() => new Rcon({ address: '127.0.0.1' })).toThrow(RconError);
        expect(() => new Rcon({ address: '127.0.0.1', password: '' })).toThrow(RconError);
        expect(() => new Rcon({ address: '127.0.0.1', password: 123 })).toThrow(RconError);
    });

    test('throws EINVAL on invalid port values', () => {
        const base = { address: '127.0.0.1', password: 'x' };
        expect(() => new Rcon({ ...base, port: 0 })).toThrow(RconError);
        expect(() => new Rcon({ ...base, port: -1 })).toThrow(RconError);
        expect(() => new Rcon({ ...base, port: 70000 })).toThrow(RconError);
        expect(() => new Rcon({ ...base, port: 'abc' })).toThrow(RconError);
        expect(() => new Rcon({ ...base, port: 3.14 })).toThrow(RconError);
    });

    test('throws EINVAL on timeout < 100', () => {
        expect(() => new Rcon({ address: '127.0.0.1', password: 'x', timeout: 50 })).toThrow(RconError);
        expect(() => new Rcon({ address: '127.0.0.1', password: 'x', timeout: 0 })).toThrow(RconError);
    });

    test('throws EINVAL on fragmentTimeout < 10', () => {
        expect(() => new Rcon({ address: '127.0.0.1', password: 'x', fragmentTimeout: 5 })).toThrow(RconError);
    });

    test('throws EINVAL on negative maxRetries', () => {
        expect(() => new Rcon({ address: '127.0.0.1', password: 'x', maxRetries: -1 })).toThrow(RconError);
    });

    test('creates instance with minimal config', () => {
        const rcon = new Rcon({ address: '127.0.0.1', password: 'test' });
        expect(rcon).toBeInstanceOf(Rcon);
    });

    test('creates instance with all options', () => {
        const rcon = new Rcon({
            address: '10.0.0.1',
            password: 'rcon_pass_123',
            port: 28960,
            timeout: 3000,
            fragmentTimeout: 500,
            maxRetries: 3,
            debug: true,
            ipv6: false,
        });
        expect(rcon).toBeInstanceOf(Rcon);
    });

    test('accepts maxRetries of 0 (disables retry)', () => {
        const rcon = new Rcon({ address: '127.0.0.1', password: 'x', maxRetries: 0 });
        expect(rcon).toBeInstanceOf(Rcon);
    });

    test('does NOT mutate the caller config object (§2.5)', () => {
        const config = { address: '127.0.0.1', password: 'test', port: 28960 };
        const snapshot = JSON.stringify(config);
        new Rcon(config);
        expect(JSON.stringify(config)).toBe(snapshot);
    });

    test('extends EventEmitter', () => {
        const { EventEmitter } = require('node:events');
        const rcon = new Rcon({ address: '127.0.0.1', password: 'test' });
        expect(rcon).toBeInstanceOf(EventEmitter);
    });
});

// ════════════════════════════════════════════════════════════════════
//  send() — Promise API
// ════════════════════════════════════════════════════════════════════

describe('Rcon — send (Promise API)', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) { await rcon.close().catch(() => {}); rcon = null; }
        if (mockServer) { await closeServer(mockServer).catch(() => {}); mockServer = null; }
    });

    test('sends command and receives realistic status response', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse(MOCK_STATUS_RESPONSE), rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        const response = await rcon.send('status');
        expect(response).toBe(MOCK_STATUS_RESPONSE);
        expect(response).toContain('mp_toujane');
        expect(response).toContain('^1Ver^7indra');
    });

    test('sends serverinfo and receives formatted dvar output', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse(MOCK_SERVERINFO_RESPONSE), rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        const response = await rcon.send('serverinfo');
        expect(response).toContain('\\gamename\\Call of Duty 2');
        expect(response).toContain('\\g_gametype\\sd');
    });

    test('strips full 10-byte header, not just 4 (§2.8)', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            // Manual response: 0xFF×4 + "print\n" + "hello"
            const packet = Buffer.from([
                0xFF, 0xFF, 0xFF, 0xFF,
                0x70, 0x72, 0x69, 0x6E, 0x74, 0x0A,  // "print\n"
                0x68, 0x65, 0x6C, 0x6C, 0x6F,          // "hello"
            ]);
            srv.send(packet, rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        const response = await rcon.send('test');
        expect(response).toBe('hello');
        expect(response).not.toContain('print');
    });

    test('accumulates multi-fragment responses (§2.9)', async () => {
        const largeStatus = buildLargeStatus(16);
        // Split into 3 fragments at arbitrary points
        const frag1 = largeStatus.substring(0, 400);
        const frag2 = largeStatus.substring(400, 800);
        const frag3 = largeStatus.substring(800);

        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse(frag1), rinfo.port, rinfo.address);
            setTimeout(() => srv.send(buildResponse(frag2), rinfo.port, rinfo.address), 20);
            setTimeout(() => srv.send(buildResponse(frag3), rinfo.port, rinfo.address), 40);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 200, maxRetries: 0,
        });

        const response = await rcon.send('status');
        expect(response).toBe(largeStatus);
        expect(response.split('\n').filter(l => l.length > 0).length).toBeGreaterThan(15);
    });

    test('rejects with ETIMEOUT when no response (§2.1)', async () => {
        const { server, port } = await createMockServer(() => { /* silence */ });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 200, maxRetries: 0,
        });

        await expect(rcon.send('status')).rejects.toThrow(RconError);
        await expect(rcon.send('status')).rejects.toMatchObject({ code: 'ETIMEOUT' });
    });

    test('retries on timeout and succeeds on later attempt (§2.12)', async () => {
        let attempts = 0;
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            attempts += 1;
            if (attempts >= 3) {
                srv.send(buildResponse(MOCK_DVAR_RESPONSE), rinfo.port, rinfo.address);
            }
            // attempts 1 and 2: silence (triggers timeout)
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 150, fragmentTimeout: 100, maxRetries: 3,
        });

        const response = await rcon.send('g_gametype');
        expect(response).toContain('"g_gametype"');
        expect(attempts).toBe(3);
    });

    test('rejects with EINVAL for empty command', async () => {
        rcon = new Rcon({ address: '127.0.0.1', password: 'test_pass' });
        await expect(rcon.send('')).rejects.toMatchObject({ code: 'EINVAL' });
    });

    test('rejects with EINVAL for non-string command', async () => {
        rcon = new Rcon({ address: '127.0.0.1', password: 'test_pass' });
        await expect(rcon.send(123)).rejects.toMatchObject({ code: 'EINVAL' });
        await expect(rcon.send(null)).rejects.toMatchObject({ code: 'EINVAL' });
    });

    test('rejects with ECLOSED after close()', async () => {
        rcon = new Rcon({ address: '127.0.0.1', password: 'test_pass' });
        await rcon.close();
        await expect(rcon.send('test')).rejects.toMatchObject({ code: 'ECLOSED' });
        rcon = null;
    });

    test('emits response event with correct args', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse(MOCK_DVAR_RESPONSE), rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        const eventPromise = new Promise(resolve => {
            rcon.on('response', (response, command) => {
                resolve({ response, command });
            });
        });

        await rcon.send('g_gametype');
        const { response, command } = await eventPromise;
        expect(response).toBe(MOCK_DVAR_RESPONSE);
        expect(command).toBe('g_gametype');
    });

    test('per-command timeout option overrides instance default', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            // Respond after 250ms
            setTimeout(() => {
                srv.send(buildResponse('late\n'), rinfo.port, rinfo.address);
            }, 250);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 100, fragmentTimeout: 100, maxRetries: 0,
        });

        // Default timeout (100ms) would fail, but per-command override (2000ms) succeeds
        const response = await rcon.send('test', { timeout: 2000 });
        expect(response).toBe('late\n');
    });
});

// ════════════════════════════════════════════════════════════════════
//  send() — Callback API
// ════════════════════════════════════════════════════════════════════

describe('Rcon — send (callback API)', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) { await rcon.close().catch(() => {}); rcon = null; }
        if (mockServer) { await closeServer(mockServer).catch(() => {}); mockServer = null; }
    });

    test('invokes callback with (null, response) on success', (done) => {
        createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse(MOCK_STATUS_RESPONSE), rinfo.port, rinfo.address);
        }).then(({ server, port }) => {
            mockServer = server;
            rcon = new Rcon({
                address: '127.0.0.1', password: 'test_pass',
                port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
            });
            rcon.send('status', (err, response) => {
                expect(err).toBeNull();
                expect(response).toBe(MOCK_STATUS_RESPONSE);
                done();
            });
        });
    });

    test('invokes callback with (error, null) on timeout', (done) => {
        createMockServer(() => { /* silence */ }).then(({ server, port }) => {
            mockServer = server;
            rcon = new Rcon({
                address: '127.0.0.1', password: 'test_pass',
                port, timeout: 150, maxRetries: 0,
            });
            rcon.send('status', (err, response) => {
                expect(err).toBeInstanceOf(RconError);
                expect(err.code).toBe('ETIMEOUT');
                expect(response).toBeNull();
                done();
            });
        });
    });

    test('callback with custom timeout parameter (3rd arg)', (done) => {
        createMockServer((msg, rinfo, srv) => {
            setTimeout(() => {
                srv.send(buildResponse('delayed\n'), rinfo.port, rinfo.address);
            }, 100);
        }).then(({ server, port }) => {
            mockServer = server;
            rcon = new Rcon({
                address: '127.0.0.1', password: 'test_pass',
                port, timeout: 100, fragmentTimeout: 100, maxRetries: 0,
            });
            rcon.send('test', (err, response) => {
                expect(err).toBeNull();
                expect(response).toBe('delayed\n');
                done();
            }, 2000);
        });
    });

    test('callback receives EINVAL for empty command', (done) => {
        rcon = new Rcon({ address: '127.0.0.1', password: 'test_pass' });
        rcon.send('', (err, response) => {
            expect(err).toBeInstanceOf(RconError);
            expect(err.code).toBe('EINVAL');
            expect(response).toBeNull();
            done();
        });
    });

    test('callback receives ECLOSED after close()', (done) => {
        rcon = new Rcon({ address: '127.0.0.1', password: 'test_pass' });
        rcon.close().then(() => {
            rcon.send('test', (err, response) => {
                expect(err).toBeInstanceOf(RconError);
                expect(err.code).toBe('ECLOSED');
                expect(response).toBeNull();
                done();
            });
        });
    });
});

// ════════════════════════════════════════════════════════════════════
//  notify() — Fire-and-Forget
// ════════════════════════════════════════════════════════════════════

describe('Rcon — notify (fire-and-forget)', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) { await rcon.close().catch(() => {}); rcon = null; }
        if (mockServer) { await closeServer(mockServer).catch(() => {}); mockServer = null; }
    });

    test('sends command and resolves with empty string', async () => {
        let receivedCommand = null;
        const { server, port } = await createMockServer((msg) => {
            receivedCommand = msg.toString('ascii', 4);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, maxRetries: 0,
        });

        const result = await rcon.notify('say ^2Server restarting!');
        expect(result).toBe('');
        // Wait a tick for the mock server to process
        await new Promise(r => setTimeout(r, 50));
        expect(receivedCommand).toContain('rcon test_pass say ^2Server restarting!');
    });

    test('resolves immediately without waiting for response', async () => {
        const { server, port } = await createMockServer(() => {
            // Server sends a response, but notify() should not wait for it
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 5000, maxRetries: 0,
        });

        const start = Date.now();
        await rcon.notify('fast_restart');
        const elapsed = Date.now() - start;
        // Should resolve in well under the 5000ms timeout
        expect(elapsed).toBeLessThan(500);
    });

    test('does not interfere with the command queue', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            const content = msg.toString('ascii', 4);
            if (content.includes('status')) {
                srv.send(buildResponse(MOCK_STATUS_RESPONSE), rinfo.port, rinfo.address);
            }
            // notify commands get no response handling
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        // Mix notify and send calls
        await rcon.notify('say ^1Hello!');
        const status = await rcon.send('status');
        await rcon.notify('say ^2Goodbye!');
        expect(status).toBe(MOCK_STATUS_RESPONSE);
    });

    test('awaitResponse: false routes through notify()', async () => {
        let receivedCommand = null;
        const { server, port } = await createMockServer((msg) => {
            receivedCommand = msg.toString('ascii', 4);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, maxRetries: 0,
        });

        const result = await rcon.send('say test', { awaitResponse: false });
        expect(result).toBe('');
        await new Promise(r => setTimeout(r, 50));
        expect(receivedCommand).toContain('say test');
    });

    test('rejects with EINVAL for empty command', async () => {
        rcon = new Rcon({ address: '127.0.0.1', password: 'test_pass' });
        await expect(rcon.notify('')).rejects.toMatchObject({ code: 'EINVAL' });
    });

    test('rejects with ECLOSED after close()', async () => {
        rcon = new Rcon({ address: '127.0.0.1', password: 'test_pass' });
        await rcon.close();
        await expect(rcon.notify('test')).rejects.toMatchObject({ code: 'ECLOSED' });
        rcon = null;
    });
});

// ════════════════════════════════════════════════════════════════════
//  Packet Building & Wire Format
// ════════════════════════════════════════════════════════════════════

describe('Rcon — packet building', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) await rcon.close().catch(() => {});
        if (mockServer) await closeServer(mockServer).catch(() => {});
    });

    test('builds correct OOB packet: 0xFF×4 + "rcon <pass> <cmd>\\n"', async () => {
        let receivedPacket;
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            receivedPacket = Buffer.from(msg);
            srv.send(buildResponse('ok\n'), rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'my_rcon_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        await rcon.send('status');

        // Verify magic header
        expect(receivedPacket[0]).toBe(0xFF);
        expect(receivedPacket[1]).toBe(0xFF);
        expect(receivedPacket[2]).toBe(0xFF);
        expect(receivedPacket[3]).toBe(0xFF);

        // Verify payload
        const payload = receivedPacket.toString('ascii', 4);
        expect(payload).toBe('rcon my_rcon_pass status\n');
    });

    test('handles commands with special characters and color codes', async () => {
        let receivedPacket;
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            receivedPacket = Buffer.from(msg);
            srv.send(buildResponse('ok\n'), rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        await rcon.send('say "^1Hello ^7World! ^2Welcome to Verindra!"');
        const payload = receivedPacket.toString('ascii', 4);
        expect(payload).toBe('rcon pass say "^1Hello ^7World! ^2Welcome to Verindra!"\n');
    });
});

// ════════════════════════════════════════════════════════════════════
//  Response Parsing Edge Cases
// ════════════════════════════════════════════════════════════════════

describe('Rcon — response parsing', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) await rcon.close().catch(() => {});
        if (mockServer) await closeServer(mockServer).catch(() => {});
    });

    test('handles non-standard response type (statusResponse)', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            const packet = Buffer.concat([
                Buffer.from([0xFF, 0xFF, 0xFF, 0xFF]),
                Buffer.from('statusResponse\n\\mapname\\mp_toujane'),
            ]);
            srv.send(packet, rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        const response = await rcon.send('getstatus');
        expect(response).toBe('statusResponse\n\\mapname\\mp_toujane');
    });

    test('ignores garbage packets without magic header', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(Buffer.from('garbage data'), rinfo.port, rinfo.address);
            setTimeout(() => {
                srv.send(buildResponse('valid\n'), rinfo.port, rinfo.address);
            }, 20);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 200, maxRetries: 0,
        });

        const response = await rcon.send('test');
        expect(response).toBe('valid\n');
    });

    test('handles very short messages (< 4 bytes) gracefully', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(Buffer.from([0xFF, 0xFF]), rinfo.port, rinfo.address);
            setTimeout(() => {
                srv.send(buildResponse('ok\n'), rinfo.port, rinfo.address);
            }, 20);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 200, maxRetries: 0,
        });

        const response = await rcon.send('test');
        expect(response).toBe('ok\n');
    });

    test('handles empty response body (just header)', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            // 0xFF×4 + "print\n" with no body
            const packet = Buffer.from([
                0xFF, 0xFF, 0xFF, 0xFF,
                0x70, 0x72, 0x69, 0x6E, 0x74, 0x0A,
            ]);
            srv.send(packet, rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        const response = await rcon.send('test');
        expect(response).toBe('');
    });
});

// ════════════════════════════════════════════════════════════════════
//  Sequential Command Queue (§2.11)
// ════════════════════════════════════════════════════════════════════

describe('Rcon — sequential command queue (§2.11)', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) await rcon.close().catch(() => {});
        if (mockServer) await closeServer(mockServer).catch(() => {});
    });

    test('processes concurrent sends sequentially in order', async () => {
        const receivedOrder = [];
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            const content = msg.toString('ascii', 4);
            const match = content.match(/^rcon test_pass (.+)\n$/);
            if (match) {
                receivedOrder.push(match[1]);
                setTimeout(() => {
                    srv.send(buildResponse(`re:${match[1]}\n`), rinfo.port, rinfo.address);
                }, 10);
            }
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        const [r1, r2, r3, r4] = await Promise.all([
            rcon.send('status'),
            rcon.send('serverinfo'),
            rcon.send('g_gametype'),
            rcon.send('mapname'),
        ]);

        expect(r1).toBe('re:status\n');
        expect(r2).toBe('re:serverinfo\n');
        expect(r3).toBe('re:g_gametype\n');
        expect(r4).toBe('re:mapname\n');
        expect(receivedOrder).toEqual(['status', 'serverinfo', 'g_gametype', 'mapname']);
    });
});

// ════════════════════════════════════════════════════════════════════
//  close() Lifecycle
// ════════════════════════════════════════════════════════════════════

describe('Rcon — close()', () => {
    test('emits close event', async () => {
        const rcon = new Rcon({ address: '127.0.0.1', password: 'test_pass' });
        const closePromise = new Promise(r => rcon.on('close', r));
        await rcon.close();
        await closePromise;
    });

    test('multiple close calls are safe (idempotent)', async () => {
        const rcon = new Rcon({ address: '127.0.0.1', password: 'test_pass' });
        await rcon.close();
        await rcon.close();
        await rcon.close();
    });

    test('rejects queued commands with ECLOSED on close', async () => {
        const { server, port } = await createMockServer(() => { /* never responds */ });

        const rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 300, maxRetries: 0,
        });

        const results = [];
        const p1 = rcon.send('cmd1').catch(err => { results.push(err); });
        const p2 = rcon.send('cmd2').catch(err => { results.push(err); });
        const p3 = rcon.send('cmd3').catch(err => { results.push(err); });

        await new Promise(r => setTimeout(r, 10));
        await rcon.close();
        await closeServer(server);
        await Promise.all([p1, p2, p3]);

        expect(results).toHaveLength(3);
        const closedErrors = results.filter(e => e.code === 'ECLOSED');
        expect(closedErrors.length).toBeGreaterThanOrEqual(2);
    });
});

// ════════════════════════════════════════════════════════════════════
//  execute() Alias
// ════════════════════════════════════════════════════════════════════

describe('Rcon — execute() alias', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) await rcon.close().catch(() => {});
        if (mockServer) await closeServer(mockServer).catch(() => {});
    });

    test('execute() works identically to send()', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse(MOCK_SERVERINFO_RESPONSE), rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        const response = await rcon.execute('serverinfo');
        expect(response).toBe(MOCK_SERVERINFO_RESPONSE);
    });
});

// ════════════════════════════════════════════════════════════════════
//  Security — Password Never Leaked
// ════════════════════════════════════════════════════════════════════

describe('Rcon — security', () => {
    test('debug mode never logs the RCON password (§2.17)', async () => {
        const debugLogs = [];
        const origLog = console.log;
        console.log = (...args) => { debugLogs.push(args.join(' ')); };

        const password = 'SUPER_SECRET_RCON_PASS_12345';
        try {
            const rcon = new Rcon({
                address: '127.0.0.1', password, debug: true,
            });
            // Trigger some debug output
            await rcon.close();
        } finally {
            console.log = origLog;
        }

        const leaked = debugLogs.some(l => l.includes(password));
        expect(leaked).toBe(false);
    });
});

// ════════════════════════════════════════════════════════════════════
//  8-bit (Latin-1) Wire Encoding
// ════════════════════════════════════════════════════════════════════

describe('Rcon — 8-bit (Latin-1) encoding', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) { await rcon.close().catch(() => {}); rcon = null; }
        if (mockServer) { await closeServer(mockServer).catch(() => {}); mockServer = null; }
    });

    test('preserves high bytes in responses (player names are not corrupted)', async () => {
        // 0xDC "Ü", 0xE9 "é" — masking the high bit would turn these into "\" and "i".
        const body = 'Player_Über  élite\n';
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            const packet = Buffer.concat([
                Buffer.from([0xFF, 0xFF, 0xFF, 0xFF]),
                Buffer.from('print\n', 'latin1'),
                Buffer.from(body, 'latin1'),
            ]);
            srv.send(packet, rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        const response = await rcon.send('status');
        expect(response).toBe(body);
        expect(response.charCodeAt(7)).toBe(0xDC); // "Ü" intact, not 0x5C "\"
    });

    test('preserves high bytes in the outgoing packet', async () => {
        let receivedPacket;
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            receivedPacket = Buffer.from(msg);
            srv.send(buildResponse('ok\n'), rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });

        await rcon.send('say Héllo');
        const payload = receivedPacket.toString('latin1', 4);
        expect(payload).toBe('rcon pass say Héllo\n');
        expect(receivedPacket.includes(0xE9)).toBe(true);
    });

    test('preserves high bytes straddling a fragment boundary', async () => {
        const body = 'XÜÉY\n'; // bytes: 58 DC C9 59 0A
        const frag1 = body.slice(0, 2); // 'XÜ' — ends on 0xDC
        const frag2 = body.slice(2);    // 'ÉY\n' — starts on 0xC9
        const mk = (s) => Buffer.concat([
            Buffer.from([0xFF, 0xFF, 0xFF, 0xFF]),
            Buffer.from('print\n', 'latin1'),
            Buffer.from(s, 'latin1'),
        ]);

        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(mk(frag1), rinfo.port, rinfo.address);
            setTimeout(() => srv.send(mk(frag2), rinfo.port, rinfo.address), 20);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 200, maxRetries: 0,
        });

        const response = await rcon.send('status');
        expect(response).toBe(body);
        expect(response.charCodeAt(1)).toBe(0xDC); // last byte of fragment 1
        expect(response.charCodeAt(2)).toBe(0xC9); // first byte of fragment 2
    });
});

// ════════════════════════════════════════════════════════════════════
//  AbortSignal Support
// ════════════════════════════════════════════════════════════════════

describe('Rcon — AbortSignal', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) { await rcon.close().catch(() => {}); rcon = null; }
        if (mockServer) { await closeServer(mockServer).catch(() => {}); mockServer = null; }
    });

    test('rejects ECANCELED when the signal is already aborted', async () => {
        rcon = new Rcon({ address: '127.0.0.1', password: 'test_pass' });
        await expect(rcon.send('status', { signal: AbortSignal.abort() }))
            .rejects.toMatchObject({ code: 'ECANCELED' });
    });

    test('aborts an in-flight command', async () => {
        const { server, port } = await createMockServer(() => { /* never responds */ });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 5000, maxRetries: 0,
        });

        const controller = new AbortController();
        const pending = rcon.send('status', { signal: controller.signal });
        setTimeout(() => controller.abort(), 20);

        await expect(pending).rejects.toMatchObject({ code: 'ECANCELED' });
    });

    test('does not retry after an abort', async () => {
        let attempts = 0;
        const { server, port } = await createMockServer(() => { attempts += 1; });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 5000, maxRetries: 5,
        });

        const controller = new AbortController();
        const pending = rcon.send('status', { signal: controller.signal });
        setTimeout(() => controller.abort(), 20);

        await expect(pending).rejects.toMatchObject({ code: 'ECANCELED' });
        await new Promise(r => setTimeout(r, 100));
        expect(attempts).toBe(1); // sent once, never retried after abort
    });

    test('rejects EINVAL for a non-AbortSignal signal', async () => {
        rcon = new Rcon({ address: '127.0.0.1', password: 'test_pass' });
        await expect(rcon.send('status', { signal: {} }))
            .rejects.toMatchObject({ code: 'EINVAL' });
    });

    test('aborts a command still queued behind a slow in-flight one', async () => {
        const { server, port } = await createMockServer(() => { /* never responds */ });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 5000, maxRetries: 0,
        });

        // 'status' goes in-flight against a silent server and stays there;
        // 'g_gametype' waits behind it in the queue.
        rcon.send('status').catch(() => {});
        const controller = new AbortController();
        const queued = rcon.send('g_gametype', { signal: controller.signal });

        await new Promise(r => setTimeout(r, 20));
        const start = Date.now();
        controller.abort();

        await expect(queued).rejects.toMatchObject({ code: 'ECANCELED' });
        // Must reject on abort, not wait out the head command's 5000ms timeout.
        expect(Date.now() - start).toBeLessThan(500);
    });
});

// ════════════════════════════════════════════════════════════════════
//  close() interrupting an in-flight command
// ════════════════════════════════════════════════════════════════════

describe('Rcon — close() interrupts in-flight command', () => {
    test('rejects the in-flight command with ECLOSED, not ETIMEOUT', async () => {
        const { server, port } = await createMockServer(() => { /* never responds */ });

        const rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 5000, maxRetries: 0,
        });

        const pending = rcon.send('status');
        await new Promise(r => setTimeout(r, 20)); // let it reach in-flight state

        const start = Date.now();
        await rcon.close();
        await expect(pending).rejects.toMatchObject({ code: 'ECLOSED' });
        // Resolves promptly rather than waiting out the 5000ms connect timeout.
        expect(Date.now() - start).toBeLessThan(1000);

        await closeServer(server);
    });

    test('does not spin through retries after close()', async () => {
        const { server, port } = await createMockServer(() => { /* never responds */ });

        const rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 5000, maxRetries: 5,
        });

        const pending = rcon.send('status');
        await new Promise(r => setTimeout(r, 20)); // reach in-flight state

        const start = Date.now();
        await rcon.close();
        await expect(pending).rejects.toMatchObject({ code: 'ECLOSED' });
        // ECLOSED is terminal: must not loop maxRetries x RETRY_DELAY before rejecting.
        expect(Date.now() - start).toBeLessThan(100);

        await closeServer(server);
    });
});

// ════════════════════════════════════════════════════════════════════
//  Socket 'error' handling & no-listener crash guard
// ════════════════════════════════════════════════════════════════════

describe('Rcon — socket error handling', () => {
    let mockServer;
    let rcon;
    let spy;

    afterEach(async () => {
        if (spy) { spy.mockRestore(); spy = null; }
        if (rcon) { await rcon.close().catch(() => {}); rcon = null; }
        if (mockServer) { await closeServer(mockServer).catch(() => {}); mockServer = null; }
    });

    // Capture the persistent UDP socket the client lazily creates on first send().
    async function captureSocket(port) {
        spy = jest.spyOn(dgram, 'createSocket');
        rcon = new Rcon({
            address: '127.0.0.1', password: 'test_pass',
            port, timeout: 2000, fragmentTimeout: 100, maxRetries: 0,
        });
        await rcon.send('status');
        const results = spy.mock.results;
        return results[results.length - 1].value;
    }

    test('emits an ESOCKET RconError when an error listener is attached', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse('ok\n'), rinfo.port, rinfo.address);
        });
        mockServer = server;

        const socket = await captureSocket(port);
        const received = new Promise(resolve => rcon.once('error', resolve));
        socket.emit('error', new Error('boom'));

        const err = await received;
        expect(err).toBeInstanceOf(RconError);
        expect(err.code).toBe('ESOCKET');
        expect(err.message).toMatch(/boom/);
    });

    test('does not throw when a socket error fires with no error listener', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse('ok\n'), rinfo.port, rinfo.address);
        });
        mockServer = server;

        const socket = await captureSocket(port);
        expect(rcon.listenerCount('error')).toBe(0);
        expect(() => socket.emit('error', new Error('boom'))).not.toThrow();
    });
});
