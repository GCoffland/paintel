import sharp from 'sharp';

export interface DHashResult {
  bits: string; // 64-char '0'|'1' bitstring suitable for PostgreSQL BIT(64)
  popcount: number;
}

/**
 * Computes a 64-bit horizontal gradient difference hash (dHash) via sharp (9x8 grayscale).
 */
export async function computeImageDHash(imageBytes: Buffer): Promise<DHashResult> {
  const raw = await sharp(imageBytes, { failOn: 'none' })
    .grayscale()
    .resize(9, 8, { fit: 'fill', kernel: sharp.kernel.lanczos3 })
    .raw()
    .toBuffer();

  if (raw.length < 72) {
    throw new Error(`Unexpected sharp 9x8 raw buffer size: ${raw.length}`);
  }

  let bits = '';
  let popcount = 0;
  for (let row = 0; row < 8; row++) {
    const offset = row * 9;
    for (let col = 0; col < 8; col++) {
      if (raw[offset + col] > raw[offset + col + 1]) {
        bits += '1';
        popcount++;
      } else {
        bits += '0';
      }
    }
  }

  return { bits, popcount };
}

/**
 * Only run HNSW <~> bit(64) deduplication when popcount is 5..59 so solid/blank
 * frames (all-0 or all-1 gradients) never collide unrelated media cards.
 */
export function isDedupEligibleDHash(dhash: DHashResult): boolean {
  return dhash.bits.length === 64 && dhash.popcount >= 5 && dhash.popcount <= 59;
}

export function hammingDistance64(bitsA: string, bitsB: string): number {
  if (bitsA.length !== 64 || bitsB.length !== 64) {
    throw new Error('Expected 64-bit strings');
  }
  let dist = 0;
  for (let i = 0; i < 64; i++) {
    if (bitsA[i] !== bitsB[i]) dist++;
  }
  return dist;
}
