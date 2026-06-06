# quake3-rcon-js

A modern, reliable RCON client for **Quake 3**, **Call of Duty**, **CoD2**, **CoD4**, and any game server using the Q3 OOB RCON protocol. Zero dependencies, 8-bit clean, fully typed. Promise-based with optional callback support and `AbortSignal` cancellation.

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
| Character encoding | `ascii` masks the high bit — corrupts 8-bit player names (`Ü` → `\`) | `latin1` — every byte preserved 1:1 |
| Cancellation | None | `AbortSignal` support |
| Types | None | Ships TypeScript declarations (`.d.ts`) |
| Security | Logs RCON password in debug mode | Never logs credentials |
| Config safety | Mutates caller's object | Frozen copy |
| IPv6 | Hardcoded `udp4` | Configurable |

## Installation

Install directly from GitHub:

```bash
npm install github:nawaftahir/Quake3-Rcon
```

Or add it to your `package.json` dependencies:

```json
{
  "dependencies": {
    "quake3-rcon-js": "github:nawaftahir/Quake3-Rcon"
  }
}
```

Then `npm install` as usual.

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
- `awaitResponse` — Set to `false` to send without waiting for a response (routes to `notify()` internally)
- `signal` — An [`AbortSignal`](https://nodejs.org/api/globals.html#class-abortsignal) to cancel the command; rejects with code `ECANCELED`

```javascript
// Cancel a slow command — e.g. when an HTTP client disconnects
const controller = new AbortController();
setTimeout(() => controller.abort(), 2000);

try {
    const status = await rcon.send('status', { signal: controller.signal });
    console.log(status);
} catch (err) {
    if (err.code === 'ECANCELED') console.log('Cancelled');
}
```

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

### `rcon.notify(command) → Promise<string>`

Send a command without waiting for a response (fire-and-forget). Uses a disposable one-shot UDP socket so it doesn't interfere with the command queue or fragment accumulation. Resolves with `''` on successful send.

Useful for commands like `say`, `tell`, or `fast_restart` where you don't need the server's reply.

```javascript
// Fire-and-forget — don't wait for response
await rcon.notify('say ^2Server restarting in 10 seconds!');

// Same thing via send() with awaitResponse: false
await rcon.send('say ^2Hello!', { awaitResponse: false });
```

### `rcon.close() → Promise<void>`

Close the UDP socket and reject any pending queued commands **and the in-flight command** with `ECLOSED` (it resolves immediately rather than waiting out its timeout). Safe to call multiple times.

### Events

| Event | Arguments | Description |
| --- | --- | --- |
| `response` | `(response, command)` | Emitted after each successful response |
| `error` | `(error)` | Socket-level errors. Only emitted when at least one `error` listener is attached, so a stray UDP error can never crash the host process |
| `close` | — | Connection closed |

### Error Codes

All errors are instances of `RconError` (extends `Error`) with a `.code` property:

| Code | Description |
| --- | --- |
| `EINVAL` | Invalid argument (bad config, empty command, bad `signal`) |
| `ETIMEOUT` | No response within configured timeout |
| `ESEND` | UDP send failure |
| `ESOCKET` | Socket-level error |
| `ECLOSED` | Operation attempted on, or interrupted by, a closed connection |
| `ECANCELED` | Command aborted via an `AbortSignal` |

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
# Install globally from GitHub
npm install -g github:nawaftahir/Quake3-Rcon

# Connect to a server
quake3-rcon 192.168.1.10 my_rcon_password
quake3-rcon 192.168.1.10 my_rcon_password 28960

# Interactive session
rcon> status
rcon> map_rotate
rcon> say Hello from RCON!
```

Press `Ctrl+C` to exit cleanly.

## TypeScript

Type declarations ship with the package — no `@types` install needed.

```typescript
import Rcon = require('quake3-rcon-js');
// or, with esModuleInterop:
// import Rcon, { RconError, RconOptions, SendOptions } from 'quake3-rcon-js';

const rcon = new Rcon({ address: '127.0.0.1', password: 'secret', port: 28960 });

const status: string = await rcon.send('status');
rcon.on('response', (response, command) => { /* both typed as string */ });

try {
    await rcon.send('status', { signal: AbortSignal.timeout(2000) });
} catch (err) {
    if (err instanceof Rcon.RconError && err.code === 'ECANCELED') { /* ... */ }
}
```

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
4. **Response Parsing**: Each incoming UDP datagram has a 10-byte header (`0xFF×4` + `"print\n"`) that is stripped. Fragments are concatenated until no more arrive within the fragment timeout window. The redirect buffer in id-tech3 servers is 1008 bytes (`SV_OUTPUTBUF_LENGTH`), so a busy `status` reply legitimately spans several `print\n` packets.
5. **8-bit Clean**: Wire data is decoded as Latin-1, not ASCII. Q3 strings are a raw byte stream — player names and chat carry bytes `0x80`–`0xFF`. Decoding as `ascii` masks the high bit (`0xDC "Ü"` → `0x5C "\"`); Latin-1 preserves every byte 1:1.
6. **Retry**: On timeout, the command is automatically retried up to `maxRetries` times with a 50ms delay between attempts. Terminal errors (`ECLOSED`, `ECANCELED`) are never retried.
7. **Fire-and-Forget**: `notify()` uses a separate one-shot UDP socket to send a command without waiting for any response, bypassing the command queue entirely.


### References and Acknowledgments

| Resource | URL |
| --- | --- |
| id Software — Quake III Arena server (`sv_main.c`, authoritative wire format) | <https://github.com/id-Software/Quake-III-Arena/blob/master/code/server/sv_main.c> |
| Original library — GitHub | <https://github.com/thbaumbach/node-quake3-rcon> |
| Original library — npm | <https://www.npmjs.com/package/quake3-rcon> |
| B3 Bot — rcon.py | <https://github.com/BigBrotherBot/big-brother-bot/blob/master/b3/parsers/q3a/rcon.py> |
| gorcon — rcon.go | <https://github.com/gorcon/rcon/blob/master/rcon.go> |
| Node.js — dgram module | <https://nodejs.org/api/dgram.html> |
| Node.js — EventEmitter | <https://nodejs.org/api/events.html> |
| Valve — Source RCON Protocol | <https://developer.valvesoftware.com/wiki/Source_RCON_Protocol> |

