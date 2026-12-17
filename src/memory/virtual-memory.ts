import type { MemoryReader } from '../types/index.ts';

export const MEMORY_SIZE = 0x10000;

export interface AddressRange {
  readonly start: number;
  readonly end: number; // inclusive
  readonly length: number;
}

/**
 * Flat 64 KB virtual address space ($0000-$FFFF) implementing 6502-style
 * little-endian reads and tracking which bytes have been explicitly loaded.
 */
export class VirtualMemory implements MemoryReader {
  private readonly data = new Uint8Array(MEMORY_SIZE);
  private readonly loaded = new Uint8Array(MEMORY_SIZE);
  private readonly ranges: AddressRange[] = [];

  readByte(addr: number): number {
    return this.data[addr & 0xffff];
  }

  readWord(addr: number): number {
    const lo = this.data[addr & 0xffff];
    const hi = this.data[(addr + 1) & 0xffff];
    return lo | (hi << 8);
  }

  writeByte(addr: number, value: number): void {
    assertValidAddress(addr);
    this.data[addr] = value & 0xff;
    this.loaded[addr] = 1;
  }

  writeBytes(baseAddr: number, bytes: Uint8Array | readonly number[]): AddressRange {
    assertValidAddress(baseAddr);
    if (baseAddr + bytes.length > MEMORY_SIZE) {
      throw new RangeError(
        `Write of ${bytes.length} bytes at $${formatAddr(baseAddr)} exceeds 16-bit address space ($FFFF).`,
      );
    }

    for (let i = 0; i < bytes.length; i++) {
      this.data[baseAddr + i] = bytes[i] & 0xff;
      this.loaded[baseAddr + i] = 1;
    }

    const range: AddressRange = {
      start: baseAddr,
      end: bytes.length > 0 ? baseAddr + bytes.length - 1 : baseAddr,
      length: bytes.length,
    };

    if (bytes.length > 0) {
      this.ranges.push(range);
    }

    return range;
  }

  isLoaded(addr: number): boolean {
    return this.loaded[addr & 0xffff] === 1;
  }

  getLoadedRanges(): readonly AddressRange[] {
    return this.ranges;
  }

  clear(): void {
    this.data.fill(0);
    this.loaded.fill(0);
    this.ranges.length = 0;
  }
}

function assertValidAddress(addr: number): void {
  if (!Number.isInteger(addr) || addr < 0 || addr >= MEMORY_SIZE) {
    throw new RangeError(`Address must be an integer in $0000-$FFFF, got ${addr}.`);
  }
}

function formatAddr(addr: number): string {
  return addr.toString(16).toUpperCase().padStart(4, '0');
}
