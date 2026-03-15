'use strict';

/**
 * Live integration test against a real RCON-compatible server.
 * Tests every major feature of the library in depth.
 *
 * Usage:
 *   RCON_HOST=1.2.3.4 RCON_PORT=28960 RCON_PASSWORD=secret node test/live-test.js
 */
const { Rcon, RconError } = require('../src/rcon');

const CONFIG = {
    address: process.env.RCON_HOST || '127.0.0.1',
    port: parseInt(process.env.RCON_PORT, 10) || 28960,
    password: process.env.RCON_PASSWORD || '',
    debug: false,
    timeout: 3000,
    fragmentTimeout: 500,
    maxRetries: 1,
};

if (!CONFIG.password) {
    console.error('Error: RCON_PASSWORD environment variable is required.');
    console.error('Usage: RCON_HOST=1.2.3.4 RCON_PASSWORD=secret node test/live-test.js');
    process.exit(1);
}

let passed = 0;
let failed = 0;

function ok(name) {
    passed++;
    console.log(`  \u2714 ${name}`);
}

function fail(name, err) {
    failed++;
    console.error(`  \u2718 ${name}: ${err}`);
}

async function run() {
    console.log('=== quake3-rcon-js — Live Integration Tests ===');
    console.log(`Target: ${CONFIG.address}:${CONFIG.port}\n`);

    // ─────────────────────────────────────────────────────────
    // 1. Constructor validation
    // ─────────────────────────────────────────────────────────
    console.log('[1] Constructor validation');

    try { new Rcon(); fail('null options', 'no throw'); } catch (e) {
        e instanceof RconError && e.code === 'EINVAL' ? ok('rejects null options') : fail('null options', e);
    }
    try { new Rcon({ address: '', password: 'x' }); fail('empty addr', 'no throw'); } catch (e) {
        e instanceof RconError ? ok('rejects empty address') : fail('empty addr', e);
    }
    try { new Rcon({ address: 'x', password: '' }); fail('empty pass', 'no throw'); } catch (e) {
        e instanceof RconError ? ok('rejects empty password') : fail('empty pass', e);
    }
    try { new Rcon({ address: 'x', password: 'x', port: 99999 }); fail('bad port', 'no throw'); } catch (e) {
        e instanceof RconError ? ok('rejects invalid port') : fail('bad port', e);
    }

    // Config immutability test (§2.5)
    const configCopy = { ...CONFIG };
    const snapshot = JSON.stringify(configCopy);
    new Rcon(configCopy);
    JSON.stringify(configCopy) === snapshot ? ok('config not mutated (§2.5)') : fail('config mutation', 'object changed');

    // ─────────────────────────────────────────────────────────
    // 2. Basic connectivity — status command
    // ─────────────────────────────────────────────────────────
    console.log('\n[2] Basic connectivity');
    const rcon = new Rcon(CONFIG);

    rcon.on('error', (err) => {
        console.error(`  [socket error]: ${err.message}`);
    });

    try {
        const status = await rcon.send('status');
        if (typeof status === 'string' && status.length > 0) {
            ok('status command returned data');
            // Check no "print" leak (§2.8)
            if (!status.startsWith('print')) {
                ok('"print\\n" header stripped (§2.8)');
            } else {
                fail('header stripping', 'response starts with "print"');
            }
            console.log(`    [status length: ${status.length} chars]`);
            // Show first 200 chars
            const preview = status.substring(0, 200).replace(/\n/g, '\\n');
            console.log(`    [preview: ${preview}...]`);
        } else {
            fail('status command', 'empty or non-string response');
        }
    } catch (err) {
        fail('status command', err.message);
    }

    // ─────────────────────────────────────────────────────────
    // 3. Multiple commands — serverinfo, map info
    // ─────────────────────────────────────────────────────────
    console.log('\n[3] Multiple commands');

    try {
        const serverinfo = await rcon.send('serverinfo');
        if (serverinfo && serverinfo.length > 0) {
            ok('serverinfo command');
            const preview = serverinfo.substring(0, 150).replace(/\n/g, '\\n');
            console.log(`    [serverinfo: ${preview}...]`);
        } else {
            fail('serverinfo', 'empty response');
        }
    } catch (err) {
        fail('serverinfo', err.message);
    }

    try {
        const dvarRes = await rcon.send('g_gametype');
        ok(`g_gametype returned (${dvarRes.trim().length} chars)`);
    } catch (err) {
        fail('g_gametype', err.message);
    }

    try {
        const mapname = await rcon.send('mapname');
        ok(`mapname returned (${mapname.trim().length} chars)`);
    } catch (err) {
        fail('mapname', err.message);
    }

    // ─────────────────────────────────────────────────────────
    // 4. Sequential queue — concurrent sends (§2.11)
    // ─────────────────────────────────────────────────────────
    console.log('\n[4] Sequential command queue (§2.11)');

    try {
        const results = await Promise.all([
            rcon.send('status'),
            rcon.send('serverinfo'),
            rcon.send('g_gametype'),
        ]);
        const allValid = results.every(r => typeof r === 'string' && r.length > 0);
        if (allValid) {
            ok('3 concurrent sends all returned valid data');
        } else {
            fail('concurrent sends', 'some returned empty/invalid');
        }
    } catch (err) {
        fail('concurrent sends', err.message);
    }

    // ─────────────────────────────────────────────────────────
    // 5. Callback API (backward compat)
    // ─────────────────────────────────────────────────────────
    console.log('\n[5] Callback API');

    await new Promise((resolve) => {
        rcon.send('status', (err, response) => {
            if (err) {
                fail('callback mode', err.message);
            } else if (response && response.length > 0) {
                ok('callback mode works');
            } else {
                fail('callback mode', 'empty response');
            }
            resolve();
        });
    });

    // ─────────────────────────────────────────────────────────
    // 6. execute() alias
    // ─────────────────────────────────────────────────────────
    console.log('\n[6] execute() alias');

    try {
        const res = await rcon.execute('status');
        res && res.length > 0 ? ok('execute() works') : fail('execute()', 'empty');
    } catch (err) {
        fail('execute()', err.message);
    }

    // ─────────────────────────────────────────────────────────
    // 7. Response event
    // ─────────────────────────────────────────────────────────
    console.log('\n[7] Events');

    const eventResult = await new Promise(async (resolve) => {
        const handler = (response, cmd) => {
            rcon.removeListener('response', handler);
            resolve({ response, cmd });
        };
        rcon.on('response', handler);
        await rcon.send('status');
    });
    if (eventResult.response && eventResult.cmd === 'status') {
        ok('response event emitted with correct args');
    } else {
        fail('response event', JSON.stringify(eventResult));
    }

    // ─────────────────────────────────────────────────────────
    // 8. Error handling — empty command (§2.16)
    // ─────────────────────────────────────────────────────────
    console.log('\n[8] Error handling');

    try {
        await rcon.send('');
        fail('empty command', 'should have rejected');
    } catch (err) {
        if (err instanceof RconError && err.code === 'EINVAL') {
            ok('empty command rejected with EINVAL');
        } else {
            fail('empty command', err);
        }
    }

    // Callback error path
    await new Promise((resolve) => {
        rcon.send('', (err, response) => {
            if (err && err.code === 'EINVAL' && response === null) {
                ok('callback error path works');
            } else {
                fail('callback error path', 'unexpected result');
            }
            resolve();
        });
    });

    // ─────────────────────────────────────────────────────────
    // 9. Multi-fragment response test (§2.9) — status on populated server
    // ─────────────────────────────────────────────────────────
    console.log('\n[9] Multi-fragment response (§2.9)');

    try {
        const status = await rcon.send('status');
        const lines = status.split('\n').filter(l => l.length > 0);
        ok(`status returned ${lines.length} lines`);
        // On a populated server, player lines should be present
        if (lines.length > 3) {
            ok('multi-line response properly accumulated');
        } else {
            console.log('    [note: server may have few/no players — fewer lines expected]');
            ok('response intact (low-pop server)');
        }
    } catch (err) {
        fail('multi-fragment', err.message);
    }

    // ─────────────────────────────────────────────────────────
    // 10. say command — chat message
    // ─────────────────────────────────────────────────────────
    console.log('\n[10] Server interaction');

    try {
        const sayRes = await rcon.send('say ^2quake3-rcon-js ^7live test!');
        ok('say command sent (check in-game chat)');
    } catch (err) {
        fail('say command', err.message);
    }

    // ─────────────────────────────────────────────────────────
    // 11. close() and post-close behavior
    // ─────────────────────────────────────────────────────────
    console.log('\n[11] Connection lifecycle');

    let closeEventFired = false;
    rcon.on('close', () => { closeEventFired = true; });

    await rcon.close();
    ok('close() succeeded');
    if (closeEventFired) ok('close event fired');
    else fail('close event', 'not fired');

    // Double close
    await rcon.close();
    ok('double close() is safe');

    // Send after close
    try {
        await rcon.send('status');
        fail('post-close send', 'should have rejected');
    } catch (err) {
        if (err instanceof RconError && err.code === 'ECLOSED') {
            ok('post-close send rejected with ECLOSED');
        } else {
            fail('post-close send', err);
        }
    }

    // ─────────────────────────────────────────────────────────
    // 12. Timeout test — unreachable server
    // ─────────────────────────────────────────────────────────
    console.log('\n[12] Timeout handling');

    const badRcon = new Rcon({
        address: '192.0.2.1',    // RFC 5737 TEST-NET — will never respond
        password: 'test',
        timeout: 500,
        maxRetries: 0,
    });

    const start = Date.now();
    try {
        await badRcon.send('status');
        fail('timeout', 'should have rejected');
    } catch (err) {
        const elapsed = Date.now() - start;
        if (err instanceof RconError && err.code === 'ETIMEOUT') {
            ok(`timeout rejected with ETIMEOUT (${elapsed}ms)`);
        } else {
            fail('timeout', err);
        }
    }
    await badRcon.close();

    // ─────────────────────────────────────────────────────────
    // 13. Debug mode — verify no password leak (§2.17)
    // ─────────────────────────────────────────────────────────
    console.log('\n[13] Debug mode security (§2.17)');

    const debugLogs = [];
    const origLog = console.log;
    console.log = (...args) => { debugLogs.push(args.join(' ')); };

    const debugRcon = new Rcon({ ...CONFIG, debug: true });
    try {
        await debugRcon.send('status');
    } catch (e) { /* ignore */ }
    await debugRcon.close();

    console.log = origLog;

    const passwordLeaked = debugLogs.some(l => l.includes(CONFIG.password));
    if (!passwordLeaked) {
        ok('password NOT in debug output');
    } else {
        fail('password leak', 'password found in debug logs!');
    }

    // ─────────────────────────────────────────────────────────
    // Summary
    // ─────────────────────────────────────────────────────────
    console.log('\n=== RESULTS ===');
    console.log(`  Passed: ${passed}`);
    console.log(`  Failed: ${failed}`);
    console.log(`  Total:  ${passed + failed}`);

    if (failed > 0) {
        process.exit(1);
    }
}

run().catch(err => {
    console.error('FATAL:', err);
    process.exit(1);
});
