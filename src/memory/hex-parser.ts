export class HexParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HexParseError';
  }
}

/**
 * Parses a human-entered hex string into a Uint8Array.
 *
 * Accepts:
 * - Space-, newline-, or comma-separated bytes ("F9 D8 E0", "F9, D8, E0")
 * - Compact hex streams ("F9D8E0")
 * - Optional "$" or "0x" prefixes per token ("$F9, 0xD8")
 * - Line comments starting with ";" or "//"
 */
export function parseHexBytes(input: string): Uint8Array {
  const withoutComments = input
    .split(/\r?\n/)
    .map((line) => line.replace(/(?:;|\/\/).*$/, ''))
    .join('\n');

  const tokens = withoutComments
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const bytes: number[] = [];

  for (const rawToken of tokens) {
    const cleaned = rawToken.replace(/^(?:0x|\$)/i, '');

    if (cleaned.length === 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
      throw new HexParseError(`Invalid hex token "${rawToken}".`);
    }
    if (cleaned.length % 2 !== 0) {
      throw new HexParseError(
        `Hex token "${rawToken}" has an odd number of digits (${cleaned.length}); expected full bytes.`,
      );
    }

    for (let i = 0; i < cleaned.length; i += 2) {
      bytes.push(parseInt(cleaned.slice(i, i + 2), 16));
    }
  }

  return Uint8Array.from(bytes);
}

/**
 * Parses a 16-bit hex address (e.g. "8000", "$8000", "0x8000") into 0x0000-0xFFFF.
 */
export function parseHexAddress(input: string): number {
  const trimmed = input.trim();
  const cleaned = trimmed.replace(/^(?:0x|\$)/i, '');

  if (cleaned.length === 0 || cleaned.length > 4 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
    throw new HexParseError(
      `Invalid 16-bit hex address "${input}". Expected 1-4 hex digits (e.g. 8000 or $8000).`,
    );
  }

  return parseInt(cleaned, 16);
}

export function formatHexByte(value: number): string {
  return (value & 0xff).toString(16).toUpperCase().padStart(2, '0');
}

export function formatHexAddress(addr: number): string {
  return (addr & 0xffff).toString(16).toUpperCase().padStart(4, '0');
}
