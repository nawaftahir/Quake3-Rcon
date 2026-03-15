# quake3-rcon-js

A modern, reliable RCON client for **Quake 3**, **Call of Duty**, **CoD2**, **CoD4**, and any game server using the Q3 OOB RCON protocol. Zero dependencies. Promise-based with optional callback support.

## Why This Library?

This is a ground-up rewrite of [`quake3-rcon`](https://www.npmjs.com/package/quake3-rcon) v1.0.2, fixing **21 documented defects** including 3 process-crashing bugs.

**Key improvements over the original:**

| Issue | Original | This Library |
| --- | --- | --- |
| Error handling | `throw` inside async callbacks — crashes the process | Proper `RconError` objects with `.code` — never crashes |
| Response parsing | Leaks `"print\n"` into every response | Strips the full 10-byte Q3 header correctly |
| Fragment support | Silent data truncation on multi-packet responses | Dual-timeout fragment accumulation |
| API | Callbacks only | `async/await` + callback support |
| Reliability | No retry, no queue | Automatic retries + sequential command queue |
| Socket lifecycle | New socket per command | Persistent socket, proper cleanup |
| Security | Logs RCON password in debug mode | Never logs credentials |
| Config safety | Mutates caller's object | Frozen copy |
| IPv6 | Hardcoded `udp4` | Configurable |

## Installation

```bash
npm install quake3-rcon-js
```

## Quick Start

### Promise API (recommended)

```javascript
const { Rcon } = require('quake3-rcon-js');

const rcon = new Rcon({
    address: '192.168.1.10', //your server's IP or hostname
    password: 'my_rcon_password', //your RCON password
    port: 28960, //your server port            
});

// Handle socket errors
rcon.on('error', (err) => {
    console.error('RCON error:', err.message);
});

try {
    const status = await rcon.send('status');
    console.log(status);

    const map = await rcon.send('map_rotate');
    console.log(map);
} catch (err) {
    console.error(`Command failed: ${err.message} (code: ${err.code})`);
} finally {
    await rcon.close();
}
```

### Callback API (Node.js error-first convention)

```javascript
const Rcon = require('quake3-rcon-js');

const rcon = new Rcon({
    address: '192.168.1.10',
    password: 'my_rcon_password',
});

rcon.send('status', (err, response) => {
    if (err) {
        console.error('Error:', err.message);
        return;
    }
    console.log('Server status:', response);
});
```

## Configuration

```javascript
const rcon = new Rcon({
    address: '127.0.0.1',       // Required — server IP or hostname
    password: 'secret',          // Required — RCON password
    port: 28960,                 // Optional — default: 27960
    timeout: 2000,               // Optional — ms to wait for first response (default: 1500)
    fragmentTimeout: 300,        // Optional — ms of silence between fragments (default: 250)
    maxRetries: 2,               // Optional — automatic retries on timeout (default: 2)
    debug: false,                // Optional — enable debug logging (default: false)
    ipv6: false,                 // Optional — use UDP6 instead of UDP4 (default: false)
});
```

### Configuration Details

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `address` | `string` | *required* | Server IP address or hostname |
| `password` | `string` | *required* | RCON password |
| `port` | `number` | `27960` | Server port (1–65535) |
| `timeout` | `number` | `1500` | Max ms to wait for first response packet |
| `fragmentTimeout` | `number` | `250` | Max ms of silence between response fragments |
| `maxRetries` | `number` | `2` | Retry count on timeout (0 = no retry) |
| `debug` | `boolean` | `false` | Enable debug logging (never logs password) |
| `ipv6` | `boolean` | `false` | Use UDP6 socket instead of UDP4 |

### Timeout Design

This library uses a **dual-timeout** model:

1. **`timeout`** — How long to wait for the *first* response packet after sending. If no packet arrives, the command is considered timed out.
2. **`fragmentTimeout`** — How long to wait for *additional* fragments after receiving a packet. Resets on every incoming fragment. When this timer fires, the response is considered complete.

This solves the original library's data truncation issue where multi-packet responses (e.g., `status` on busy servers) would be silently cut off.

## API Reference

### `new Rcon(options)`

Creates a new RCON client. Validates all options and freezes the config. No socket is created until the first `send()` call.

Throws `RconError` with code `EINVAL` if options are invalid.

### `rcon.send(command, [options]) → Promise<string>`

Send an RCON command and receive the response.

```javascript
const response = await rcon.send('status');
const response = await rcon.send('status', { timeout: 5000 });
```

Per-command options override instance defaults:

- `timeout` — Override timeout for this command
- `fragmentTimeout` — Override fragment timeout
- `maxRetries` — Override retry count

### `rcon.send(command, callback, [timeout])`

Callback mode with Node.js error-first convention.

```javascript
rcon.send('status', (err, response) => {
    if (err) return console.error(err);
    console.log(response);
});
```

### `rcon.execute(command, [options]) → Promise<string>`

Alias for `send()`. Matches gorcon's API naming.

### `rcon.close() → Promise<void>`

Close the UDP socket and reject any pending queued commands. Safe to call multiple times.

### Events

| Event | Arguments | Description |
| --- | --- | --- |
| `response` | `(response, command)` | Emitted after each successful response |
| `error` | `(error)` | Socket-level errors |
| `close` | — | Connection closed |

### Error Codes

All errors are instances of `RconError` (extends `Error`) with a `.code` property:

| Code | Description |
| --- | --- |
| `EINVAL` | Invalid argument (bad config, empty command) |
| `ETIMEOUT` | No response within configured timeout |
| `ESEND` | UDP send failure |
| `ESOCKET` | Socket-level error |
| `ECLOSED` | Operation on a closed connection |

```javascript
const { RconError } = require('quake3-rcon-js');

try {
    await rcon.send('status');
} catch (err) {
    if (err instanceof RconError) {
        switch (err.code) {
            case 'ETIMEOUT': console.log('Server not responding'); break;
            case 'ECLOSED':  console.log('Connection was closed'); break;
            default:         console.error(err.message);
        }
    }
}
```

## CLI Usage

```bash
# Install globally
npm install -g quake3-rcon-js

# Connect to a server
quake3-rcon 192.168.1.10 my_rcon_password
quake3-rcon 192.168.1.10 my_rcon_password 28960

# Interactive session
rcon> status
rcon> map_rotate
rcon> say Hello from RCON!
```

Press `Ctrl+C` to exit cleanly.

## Migration from `quake3-rcon`

### Constructor — unchanged

```javascript
// Before
const Q3RCon = require('quake3-rcon');
const rcon = new Q3RCon({ address: '127.0.0.1', password: 'test' });

// After — same pattern works
const Rcon = require('quake3-rcon-js');
const rcon = new Rcon({ address: '127.0.0.1', password: 'test' });
```

### send() — callbacks now use error-first convention

```javascript
// Before — callback receives only the response
rcon.send('status', (response) => {
    console.log(response);
});

// After — callback receives (error, response)
rcon.send('status', (err, response) => {
    if (err) return console.error(err);
    console.log(response);
});
```

### send() — Promise API (new)

```javascript
// New — no more nested callbacks
try {
    const response = await rcon.send('status');
    console.log(response);
} catch (err) {
    console.error(err.message);
}
```

### close() — new, recommended

```javascript
// Before — no cleanup, socket leaked
// After — proper cleanup
await rcon.close();
```

## How It Works

1. **Connection**: A single UDP socket is created lazily on the first `send()` and reused for all subsequent commands.
2. **Command Queue**: Commands are processed sequentially (one at a time) because Q3 RCON responses carry no packet ID — there's no way to match responses to commands if multiple are in flight.
3. **Packet Format**: `0xFF×4` + `"rcon <password> <command>\n"` — the standard Quake 3 OOB (out-of-band) wire protocol.
4. **Response Parsing**: Each incoming UDP datagram has a 10-byte header (`0xFF×4` + `"print\n"`) that is stripped. Fragments are concatenated until no more arrive within the fragment timeout window.
5. **Retry**: On timeout, the command is automatically retried up to `maxRetries` times with a 50ms delay between attempts.


### References and Acknowledgments

| Resource | URL |
| --- | --- |
| Original library — GitHub | <https://github.com/thbaumbach/node-quake3-rcon> |
| Original library — npm | <https://www.npmjs.com/package/quake3-rcon> |
| B3 Bot — rcon.py | <https://github.com/BigBrotherBot/big-brother-bot/blob/master/b3/parsers/q3a/rcon.py> |
| gorcon — rcon.go | <https://github.com/gorcon/rcon/blob/master/rcon.go> |
| Node.js — dgram module | <https://nodejs.org/api/dgram.html> |
| Node.js — EventEmitter | <https://nodejs.org/api/events.html> |
| Valve — Source RCON Protocol | <https://developer.valvesoftware.com/wiki/Source_RCON_Protocol> |

