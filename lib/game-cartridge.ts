// Byte counts from the cartridge header. RAM with no battery lasts only for the
// current play session. The player can also open older approved GB cartridges.
export function batteryRamSize(mapper: number, code: number): number {
  if (mapper === 0x06) return 512; // MBC2 has built-in RAM.
  if (![0x03, 0x09, 0x0d, 0x10, 0x13, 0x1b, 0x1e].includes(mapper)) return 0;
  return [0, 2048, 8192, 32768, 131072, 65536][code] ?? 0;
}
