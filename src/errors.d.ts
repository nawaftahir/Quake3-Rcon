/** Machine-readable codes carried by {@link RconError}. */
export type RconErrorCode =
    | 'EINVAL'
    | 'ETIMEOUT'
    | 'ESEND'
    | 'ESOCKET'
    | 'ECLOSED'
    | 'ECANCELED';

/**
 * Typed error for RCON operations, carrying a machine-readable `code`.
 */
export class RconError extends Error {
    name: 'RconError';
    code: RconErrorCode;
    constructor(message: string, code: RconErrorCode);
}
