'use strict';

const dgram = require('node:dgram');
const { Rcon, RconError } = require('../src/rcon');

// ════════════════════════════════════════════════════════════════════
//  Test Helpers
// ════════════════════════════════════════════════════════════════════

/**
 * Create a mock Q3 RCON server on a random port.
 * @param {Function} handler - (msg, rinfo, server) => void
 * @returns {Promise<{server: dgram.Socket, port: number}>}
 */
function createMockServer(handler) {
    return new Promise((resolve) => {
        const server = dgram.createSocket('udp4');
        server.on('message', (msg, rinfo) => handler(msg, rinfo, server));
        server.bind(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({ server, port });
        });
    });
}

/**
 * Build a Q3 RCON response packet: 0xFF×4 + "print\n" + body
 * @param {string} body
 * @returns {Buffer}
 */
function buildResponse(body) {
    const header = Buffer.from([0xFF, 0xFF, 0xFF, 0xFF]);
    const type = Buffer.from('print\n');
    const bodyBuf = Buffer.from(body, 'ascii');
    return Buffer.concat([header, type, bodyBuf]);
}

/**
 * Close a server safely.
 * @param {dgram.Socket} server
 * @returns {Promise<void>}
 */
function closeServer(server) {
    return new Promise(resolve => server.close(resolve));
}

// ════════════════════════════════════════════════════════════════════
//  Test Suites
// ════════════════════════════════════════════════════════════════════

describe('RconError', () => {
    test('is an instance of Error', () => {
        const err = new RconError('test message', 'ECODE');
        expect(err).toBeInstanceOf(Error);
        expect(err).toBeInstanceOf(RconError);
    });

    test('has name, message, and code properties', () => {
        const err = new RconError('something failed', 'ETIMEOUT');
        expect(err.name).toBe('RconError');
        expect(err.message).toBe('something failed');
        expect(err.code).toBe('ETIMEOUT');
    });

    test('has a stack trace', () => {
        const err = new RconError('test', 'EINVAL');
        expect(err.stack).toBeDefined();
        expect(err.stack).toContain('RconError');
    });
});

describe('Rcon — constructor', () => {
    test('throws EINVAL on missing options', () => {
        expect(() => new Rcon()).toThrow(RconError);
        expect(() => new Rcon(null)).toThrow(RconError);
        expect(() => new Rcon('string')).toThrow(RconError);
    });

    test('throws EINVAL on missing address', () => {
        expect(() => new Rcon({ password: 'test' })).toThrow(RconError);
        expect(() => new Rcon({ address: '', password: 'test' })).toThrow(RconError);
    });

    test('throws EINVAL on missing password', () => {
        expect(() => new Rcon({ address: '127.0.0.1' })).toThrow(RconError);
        expect(() => new Rcon({ address: '127.0.0.1', password: '' })).toThrow(RconError);
    });

    test('throws EINVAL on invalid port', () => {
        expect(() => new Rcon({ address: '127.0.0.1', password: 'x', port: 0 })).toThrow(RconError);
        expect(() => new Rcon({ address: '127.0.0.1', password: 'x', port: 70000 })).toThrow(RconError);
        expect(() => new Rcon({ address: '127.0.0.1', password: 'x', port: -1 })).toThrow(RconError);
        expect(() => new Rcon({ address: '127.0.0.1', password: 'x', port: 'abc' })).toThrow(RconError);
    });

    test('throws EINVAL on timeout < 100', () => {
        expect(() => new Rcon({ address: '127.0.0.1', password: 'x', timeout: 50 })).toThrow(RconError);
    });

    test('throws EINVAL on fragmentTimeout < 10', () => {
        expect(() => new Rcon({ address: '127.0.0.1', password: 'x', fragmentTimeout: 5 })).toThrow(RconError);
    });

    test('throws EINVAL on negative maxRetries', () => {
        expect(() => new Rcon({ address: '127.0.0.1', password: 'x', maxRetries: -1 })).toThrow(RconError);
    });

    test('creates instance with valid minimal config', () => {
        const rcon = new Rcon({ address: '127.0.0.1', password: 'test' });
        expect(rcon).toBeInstanceOf(Rcon);
    });

    test('creates instance with all options', () => {
        const rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port: 28960,
            timeout: 2000,
            fragmentTimeout: 300,
            maxRetries: 3,
            debug: true,
            ipv6: false,
        });
        expect(rcon).toBeInstanceOf(Rcon);
    });

    test('does NOT mutate the caller config object (§2.5 fix)', () => {
        const config = { address: '127.0.0.1', password: 'test' };
        const snapshot = JSON.stringify(config);
        new Rcon(config);
        expect(JSON.stringify(config)).toBe(snapshot);
    });

    test('allows maxRetries of 0', () => {
        const rcon = new Rcon({ address: '127.0.0.1', password: 'x', maxRetries: 0 });
        expect(rcon).toBeInstanceOf(Rcon);
    });
});

describe('Rcon — send (Promise API)', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) {
            await rcon.close().catch(() => {});
            rcon = null;
        }
        if (mockServer) {
            await closeServer(mockServer).catch(() => {});
            mockServer = null;
        }
    });

    test('sends command and receives response', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse('map: mp_toujane\n'), rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 2000,
            fragmentTimeout: 100,
            maxRetries: 0,
        });

        const response = await rcon.send('status');
        expect(response).toBe('map: mp_toujane\n');
    });

    test('strips full 10-byte header, not just 4 (§2.8 fix)', async () => {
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
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 2000,
            fragmentTimeout: 100,
            maxRetries: 0,
        });

        const response = await rcon.send('test');
        expect(response).toBe('hello');
        expect(response).not.toContain('print');
    });

    test('accumulates multi-fragment responses (§2.9 fix)', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            const frag1 = buildResponse('part1\n');
            const frag2 = buildResponse('part2\n');
            srv.send(frag1, rinfo.port, rinfo.address);
            setTimeout(() => srv.send(frag2, rinfo.port, rinfo.address), 30);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 2000,
            fragmentTimeout: 200,
            maxRetries: 0,
        });

        const response = await rcon.send('status');
        expect(response).toBe('part1\npart2\n');
    });

    test('rejects with ETIMEOUT when no response (§2.1 fix — no throw)', async () => {
        const { server, port } = await createMockServer(() => {
            // intentionally no response
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 200,
            maxRetries: 0,
        });

        await expect(rcon.send('status')).rejects.toThrow(RconError);
        await expect(rcon.send('status')).rejects.toMatchObject({ code: 'ETIMEOUT' });
    });

    test('retries on timeout when maxRetries > 0 (§2.12 fix)', async () => {
        let attempts = 0;
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            attempts++;
            if (attempts >= 2) {
                srv.send(buildResponse('success\n'), rinfo.port, rinfo.address);
            }
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 150,
            fragmentTimeout: 100,
            maxRetries: 2,
        });

        const response = await rcon.send('status');
        expect(response).toBe('success\n');
        expect(attempts).toBe(2);
    });

    test('rejects with EINVAL for empty command', async () => {
        rcon = new Rcon({ address: '127.0.0.1', password: 'test' });
        await expect(rcon.send('')).rejects.toThrow(RconError);
        await expect(rcon.send('')).rejects.toMatchObject({ code: 'EINVAL' });
    });

    test('rejects with ECLOSED after close()', async () => {
        rcon = new Rcon({ address: '127.0.0.1', password: 'test' });
        await rcon.close();
        await expect(rcon.send('test')).rejects.toThrow(RconError);
        await expect(rcon.send('test')).rejects.toMatchObject({ code: 'ECLOSED' });
        rcon = null;
    });

    test('emits response event on success', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse('event-test\n'), rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 2000,
            fragmentTimeout: 100,
            maxRetries: 0,
        });

        const eventPromise = new Promise(resolve => {
            rcon.on('response', (response, command) => {
                resolve({ response, command });
            });
        });

        await rcon.send('mystatus');
        const { response, command } = await eventPromise;
        expect(response).toBe('event-test\n');
        expect(command).toBe('mystatus');
    });
});

describe('Rcon — send (callback API)', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) {
            await rcon.close().catch(() => {});
            rcon = null;
        }
        if (mockServer) {
            await closeServer(mockServer).catch(() => {});
            mockServer = null;
        }
    });

    test('invokes callback with (null, response) on success', (done) => {
        createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse('cb-test\n'), rinfo.port, rinfo.address);
        }).then(({ server, port }) => {
            mockServer = server;
            rcon = new Rcon({
                address: '127.0.0.1',
                password: 'test',
                port,
                timeout: 2000,
                fragmentTimeout: 100,
                maxRetries: 0,
            });

            rcon.send('test', (err, response) => {
                expect(err).toBeNull();
                expect(response).toBe('cb-test\n');
                done();
            });
        });
    });

    test('invokes callback with (error, null) on timeout', (done) => {
        createMockServer(() => {
            // no response
        }).then(({ server, port }) => {
            mockServer = server;
            rcon = new Rcon({
                address: '127.0.0.1',
                password: 'test',
                port,
                timeout: 150,
                maxRetries: 0,
            });

            rcon.send('test', (err, response) => {
                expect(err).toBeInstanceOf(RconError);
                expect(err.code).toBe('ETIMEOUT');
                expect(response).toBeNull();
                done();
            });
        });
    });

    test('callback with custom timeout parameter', (done) => {
        createMockServer((msg, rinfo, srv) => {
            // Respond after 100ms
            setTimeout(() => {
                srv.send(buildResponse('delayed\n'), rinfo.port, rinfo.address);
            }, 100);
        }).then(({ server, port }) => {
            mockServer = server;
            rcon = new Rcon({
                address: '127.0.0.1',
                password: 'test',
                port,
                timeout: 150, // default too short
                fragmentTimeout: 100,
                maxRetries: 0,
            });

            // Override timeout to 2000ms via third argument
            rcon.send('test', (err, response) => {
                expect(err).toBeNull();
                expect(response).toBe('delayed\n');
                done();
            }, 2000);
        });
    });
});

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
            address: '127.0.0.1',
            password: 'mypass',
            port,
            timeout: 2000,
            fragmentTimeout: 100,
            maxRetries: 0,
        });

        await rcon.send('status');

        // Verify magic header
        expect(receivedPacket[0]).toBe(0xFF);
        expect(receivedPacket[1]).toBe(0xFF);
        expect(receivedPacket[2]).toBe(0xFF);
        expect(receivedPacket[3]).toBe(0xFF);

        // Verify payload
        const payload = receivedPacket.toString('ascii', 4);
        expect(payload).toBe('rcon mypass status\n');
    });

    test('handles command with special characters', async () => {
        let receivedPacket;
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            receivedPacket = Buffer.from(msg);
            srv.send(buildResponse('ok\n'), rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1',
            password: 'pass',
            port,
            timeout: 2000,
            fragmentTimeout: 100,
            maxRetries: 0,
        });

        await rcon.send('say "Hello World!"');
        const payload = receivedPacket.toString('ascii', 4);
        expect(payload).toBe('rcon pass say "Hello World!"\n');
    });
});

describe('Rcon — sequential command queue (§2.11 fix)', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) await rcon.close().catch(() => {});
        if (mockServer) await closeServer(mockServer).catch(() => {});
    });

    test('processes concurrent sends sequentially', async () => {
        const receivedOrder = [];
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            const content = msg.toString('ascii', 4);
            const match = content.match(/^rcon test (.+)\n$/);
            if (match) {
                receivedOrder.push(match[1]);
                setTimeout(() => {
                    srv.send(buildResponse(`re-${match[1]}\n`), rinfo.port, rinfo.address);
                }, 10);
            }
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 2000,
            fragmentTimeout: 100,
            maxRetries: 0,
        });

        // Fire three commands concurrently
        const [r1, r2, r3] = await Promise.all([
            rcon.send('cmd1'),
            rcon.send('cmd2'),
            rcon.send('cmd3'),
        ]);

        expect(r1).toBe('re-cmd1\n');
        expect(r2).toBe('re-cmd2\n');
        expect(r3).toBe('re-cmd3\n');
        expect(receivedOrder).toEqual(['cmd1', 'cmd2', 'cmd3']);
    });
});

describe('Rcon — response parsing', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) await rcon.close().catch(() => {});
        if (mockServer) await closeServer(mockServer).catch(() => {});
    });

    test('handles response without "print\\n" type gracefully', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            // Non-standard response: 0xFF×4 + "statusResponse\ndata"
            const packet = Buffer.concat([
                Buffer.from([0xFF, 0xFF, 0xFF, 0xFF]),
                Buffer.from('statusResponse\ndata'),
            ]);
            srv.send(packet, rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 2000,
            fragmentTimeout: 100,
            maxRetries: 0,
        });

        const response = await rcon.send('getstatus');
        expect(response).toBe('statusResponse\ndata');
    });

    test('ignores packets without magic header', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            // Send garbage first, then a valid response
            srv.send(Buffer.from('garbage'), rinfo.port, rinfo.address);
            setTimeout(() => {
                srv.send(buildResponse('valid\n'), rinfo.port, rinfo.address);
            }, 20);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 2000,
            fragmentTimeout: 200,
            maxRetries: 0,
        });

        const response = await rcon.send('test');
        expect(response).toBe('valid\n');
    });

    test('handles very short messages gracefully', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            // 2-byte message (too short to be valid)
            srv.send(Buffer.from([0xFF, 0xFF]), rinfo.port, rinfo.address);
            setTimeout(() => {
                srv.send(buildResponse('ok\n'), rinfo.port, rinfo.address);
            }, 20);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 2000,
            fragmentTimeout: 200,
            maxRetries: 0,
        });

        const response = await rcon.send('test');
        expect(response).toBe('ok\n');
    });
});

describe('Rcon — close()', () => {
    test('emits close event', async () => {
        const rcon = new Rcon({ address: '127.0.0.1', password: 'test' });
        const closePromise = new Promise(r => rcon.on('close', r));
        await rcon.close();
        await closePromise;
    });

    test('multiple close calls are safe', async () => {
        const rcon = new Rcon({ address: '127.0.0.1', password: 'test' });
        await rcon.close();
        await rcon.close();
        await rcon.close();
    });

    test('rejects queued commands on close', async () => {
        const { server, port } = await createMockServer(() => {
            // intentionally slow — never responds
        });

        const rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 300,
            maxRetries: 0,
        });

        // Collect rejections — attach .catch() immediately to avoid unhandled rejection
        const results = [];
        const p1 = rcon.send('cmd1').catch(err => { results.push(err); });
        const p2 = rcon.send('cmd2').catch(err => { results.push(err); });
        const p3 = rcon.send('cmd3').catch(err => { results.push(err); });

        // Close immediately — queued commands should be rejected with ECLOSED
        await new Promise(r => setTimeout(r, 10));
        await rcon.close();
        await closeServer(server);

        // Wait for in-flight command to settle (via its timeout)
        await Promise.all([p1, p2, p3]);

        // All three should have been rejected
        expect(results).toHaveLength(3);
        // Queued commands (cmd2 & cmd3) rejected with ECLOSED
        const closedErrors = results.filter(e => e.code === 'ECLOSED');
        expect(closedErrors.length).toBeGreaterThanOrEqual(2);
    });
});

describe('Rcon — execute() alias', () => {
    let mockServer;
    let rcon;

    afterEach(async () => {
        if (rcon) await rcon.close().catch(() => {});
        if (mockServer) await closeServer(mockServer).catch(() => {});
    });

    test('execute() works identically to send()', async () => {
        const { server, port } = await createMockServer((msg, rinfo, srv) => {
            srv.send(buildResponse('exec-test\n'), rinfo.port, rinfo.address);
        });
        mockServer = server;

        rcon = new Rcon({
            address: '127.0.0.1',
            password: 'test',
            port,
            timeout: 2000,
            fragmentTimeout: 100,
            maxRetries: 0,
        });

        const response = await rcon.execute('status');
        expect(response).toBe('exec-test\n');
    });
});
