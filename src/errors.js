'use strict';

/**
 * Custom error class for RCON operations.
 * Provides typed error codes for programmatic error handling.
 *
 * Error codes:
 *   EINVAL   — Invalid argument (bad config, empty command)
 *   ETIMEOUT — No response within the configured timeout
 *   ESEND    — UDP send failure
 *   ESOCKET  — Socket-level error (ECONNREFUSED, etc.)
 *   ECLOSED  — Operation attempted on a closed connection
 */
class RconError extends Error {
    /**
     * @param {string} message - Human-readable error description
     * @param {string} code    - Machine-readable error code
     */
    constructor(message, code) {
        super(message);
        this.name = 'RconError';
        this.code = code;
    }
}

module.exports = { RconError };
