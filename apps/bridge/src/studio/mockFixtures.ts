import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

// ───────────────────────────── Pure-JS CRC32 ─────────────────────────────

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ───────────────────────────── Synthetic RGBA PNG Encoder ─────────────────────────────

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

type Rgba = [number, number, number, number];

/**
 * Render a clean geometric character/sticker RGBA PNG completely in memory (zero external assets).
 */
export function generateStickerPng(
  width: number,
  height: number,
  opts: {
    bodyColor: Rgba;
    accentColor: Rgba;
    bgColor?: Rgba;
    bounceDy?: number;
    earTilt?: number;
  },
): Buffer {
  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(rowBytes * height);
  const bg: Rgba = opts.bgColor ?? [0, 0, 0, 0];
  const [br, bgc, bb, ba] = opts.bodyColor;
  const [ar, ag, ab, aa] = opts.accentColor;

  const cx = width * 0.5;
  const cy = height * 0.46 + (opts.bounceDy ?? 0);
  const rx = width * 0.28;
  const ry = height * 0.25;
  const earOffset = opts.earTilt ?? 0;

  for (let y = 0; y < height; y++) {
    const rowOff = y * rowBytes;
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x++) {
      let r = bg[0];
      let g = bg[1];
      let b = bg[2];
      let a = bg[3];

      // Head / body oval
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      const d2 = dx * dx + dy * dy;

      // Two round ears
      const lx = (x - (cx - rx * 0.62)) / (rx * 0.26);
      const ly = (y - (cy - ry * 0.85 - earOffset)) / (ry * 0.34);
      const rxe = (x - (cx + rx * 0.62)) / (rx * 0.26);
      const rye = (y - (cy - ry * 0.85 + earOffset)) / (ry * 0.34);
      const inEar = lx * lx + ly * ly <= 1 || rxe * rxe + rye * rye <= 1;

      if (d2 <= 1.12 || inEar) {
        // Dark warm espresso outline
        if (d2 > 0.92 && !inEar) {
          r = 56;
          g = 29;
          b = 21;
          a = 255;
        } else {
          r = br;
          g = bgc;
          b = bb;
          a = ba;
        }
      }

      // Rosy cheeks
      const clx = (x - (cx - rx * 0.42)) / (rx * 0.16);
      const cly = (y - (cy + ry * 0.14)) / (ry * 0.12);
      const crx = (x - (cx + rx * 0.42)) / (rx * 0.16);
      const cry = (y - (cy + ry * 0.14)) / (ry * 0.12);
      if (clx * clx + cly * cly <= 1 || crx * crx + cry * cry <= 1) {
        r = ar;
        g = ag;
        b = ab;
        a = aa;
      }

      // Eyes
      const elx = (x - (cx - rx * 0.3)) / (rx * 0.08);
      const ely = (y - (cy - ry * 0.08)) / (ry * 0.1);
      const erx = (x - (cx + rx * 0.3)) / (rx * 0.08);
      const ery = (y - (cy - ry * 0.08)) / (ry * 0.1);
      if (elx * elx + ely * ely <= 1 || erx * erx + ery * ery <= 1) {
        r = 35;
        g = 31;
        b = 29;
        a = 255;
      }

      const px = rowOff + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const compressed = deflateSync(raw, { level: 1 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))]);
}

/**
 * Generate a 2-frame horizontal 480x480 sprite atlas PNG (960x480) with subtle bounce animation.
 */
export function generateAtlas480Png(bodyColor: Rgba, accentColor: Rgba): Buffer {
  const frameW = 480;
  const frameH = 480;
  const totalW = frameW * 2;
  const rowBytes = 1 + totalW * 4;
  const raw = Buffer.alloc(rowBytes * frameH);

  const [br, bgc, bb, ba] = bodyColor;
  const [ar, ag, ab, aa] = accentColor;

  for (let frame = 0; frame < 2; frame++) {
    const xOff = frame * frameW;
    const cx = frameW * 0.5;
    const cy = frameH * 0.44 + (frame === 1 ? -14 : 6);
    const rx = frameW * 0.27;
    const ry = frameH * 0.24;

    for (let y = 0; y < frameH; y++) {
      const rowOff = y * rowBytes;
      raw[rowOff] = 0;
      for (let x = 0; x < frameW; x++) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        const d2 = dx * dx + dy * dy;
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;

        if (d2 <= 1.1) {
          if (d2 > 0.92) {
            r = 56;
            g = 29;
            b = 21;
            a = 255;
          } else {
            r = br;
            g = bgc;
            b = bb;
            a = ba;
          }
        }
        const clx = (x - (cx - rx * 0.42)) / (rx * 0.16);
        const cly = (y - (cy + ry * 0.15)) / (ry * 0.12);
        const crx = (x - (cx + rx * 0.42)) / (rx * 0.16);
        const cry = (y - (cy + ry * 0.15)) / (ry * 0.12);
        if (clx * clx + cly * cly <= 1 || crx * crx + cry * cry <= 1) {
          r = ar;
          g = ag;
          b = ab;
          a = aa;
        }
        const elx = (x - (cx - rx * 0.3)) / (rx * 0.08);
        const ely = (y - (cy - ry * 0.08)) / (ry * 0.1);
        const erx = (x - (cx + rx * 0.3)) / (rx * 0.08);
        const ery = (y - (cy - ry * 0.08)) / (ry * 0.1);
        if (elx * elx + ely * ely <= 1 || erx * erx + ery * ery <= 1) {
          r = 35;
          g = 31;
          b = 29;
          a = 255;
        }

        const px = rowOff + 1 + (xOff + x) * 4;
        raw[px] = r;
        raw[px + 1] = g;
        raw[px + 2] = b;
        raw[px + 3] = a;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(totalW, 0);
  ihdr.writeUInt32BE(frameH, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const compressed = deflateSync(raw, { level: 1 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))]);
}

// ───────────────────────────── Pure-JS Valid Store ZIP Builder ─────────────────────────────

export interface ZipEntryInput {
  name: string;
  data: Buffer;
}

/**
 * Build a clean, deterministic, valid ZIP archive (store method 0, exact CRC32, regular file mode 0644).
 * Guaranteed to pass strict Zip Slip / Zip Bomb / magic-byte validators.
 */
export function buildValidZip(entries: ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const checksum = crc32(data);

    // Local file header (30 bytes + name)
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(0, 8); // compression: store
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0x5821, 12); // mod date
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, data);

    // Central directory header (46 bytes + name)
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix + version 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5821, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file permissions
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += 30 + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// ───────────────────────────── Cached Synthetic Fixture Assets ─────────────────────────────

export interface MockAssetFixture {
  bytes: Buffer;
  sha256: string;
  mime: string;
  width: number;
  height: number;
  filename: string;
}

export interface MockFixturesBundle {
  masterPrimary: MockAssetFixture;
  masterAltA: MockAssetFixture;
  masterAltB: MockAssetFixture;
  styleRef: MockAssetFixture;
  stickerPass: MockAssetFixture;
  stickerWarn: MockAssetFixture;
  stickerV2: MockAssetFixture;
  stickerMorning: MockAssetFixture;
  keyframeOptionA: MockAssetFixture;
  keyframeOptionB: MockAssetFixture;
  atlas480: MockAssetFixture;
  nocap480: MockAssetFixture;
  staticArt: Record<'banner' | 'cover' | 'icon' | 'reward_guide' | 'reward_thanks' | 'avatar', MockAssetFixture>;
  exportZip: { bytes: Buffer; sha256: string; filename: string };
}

function makeFixture(bytes: Buffer, width: number, height: number, filename: string, mime = 'image/png'): MockAssetFixture {
  return {
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    mime,
    width,
    height,
    filename,
  };
}

let cachedBundle: MockFixturesBundle | null = null;

export function getMockFixtures(): MockFixturesBundle {
  if (cachedBundle) return cachedBundle;

  const cream: Rgba = [255, 244, 224, 255];
  const peach: Rgba = [245, 148, 120, 255];
  const mint: Rgba = [178, 232, 214, 255];
  const honey: Rgba = [252, 224, 152, 255];
  const sky: Rgba = [184, 216, 250, 255];
  const persimmon: Rgba = [240, 90, 55, 255];
  const warmBg: Rgba = [251, 248, 243, 255];

  const masterPrimary = makeFixture(
    generateStickerPng(240, 240, { bodyColor: cream, accentColor: peach, bgColor: warmBg }),
    240,
    240,
    'master_mochi_a.png',
  );
  const masterAltA = makeFixture(
    generateStickerPng(240, 240, { bodyColor: honey, accentColor: persimmon, bgColor: warmBg, earTilt: 6 }),
    240,
    240,
    'master_mochi_b.png',
  );
  const masterAltB = makeFixture(
    generateStickerPng(240, 240, { bodyColor: mint, accentColor: peach, bgColor: warmBg, bounceDy: -8 }),
    240,
    240,
    'master_mochi_c.png',
  );
  const styleRef = makeFixture(
    generateStickerPng(240, 240, { bodyColor: sky, accentColor: peach, bgColor: warmBg }),
    240,
    240,
    'style_ref_01.png',
  );

  const stickerPass = makeFixture(
    generateStickerPng(240, 240, { bodyColor: cream, accentColor: peach }),
    240,
    240,
    'sticker_01_v1.png',
  );
  const stickerV2 = makeFixture(
    generateStickerPng(240, 240, { bodyColor: honey, accentColor: persimmon, bounceDy: -10 }),
    240,
    240,
    'sticker_01_v2.png',
  );
  const stickerWarn = makeFixture(
    generateStickerPng(240, 240, { bodyColor: mint, accentColor: persimmon, earTilt: 5 }),
    240,
    240,
    'sticker_02_v1.png',
  );
  const stickerMorning = makeFixture(
    generateStickerPng(240, 240, { bodyColor: sky, accentColor: honey }),
    240,
    240,
    'sticker_04_v1.png',
  );
  const keyframeOptionA = makeFixture(
    generateStickerPng(240, 240, { bodyColor: cream, accentColor: persimmon, bounceDy: -6 }),
    240,
    240,
    'kf_opt_a.png',
  );
  const keyframeOptionB = makeFixture(
    generateStickerPng(240, 240, { bodyColor: honey, accentColor: peach, bounceDy: 6 }),
    240,
    240,
    'kf_opt_b.png',
  );

  const atlas480 = makeFixture(generateAtlas480Png(cream, peach), 960, 480, 'atlas_480.png');
  const nocap480 = makeFixture(
    generateStickerPng(480, 480, { bodyColor: cream, accentColor: peach }),
    480,
    480,
    'nocap_480.png',
  );

  const staticArt = {
    banner: makeFixture(generateStickerPng(300, 160, { bodyColor: cream, accentColor: persimmon, bgColor: warmBg }), 300, 160, 'banner.png'),
    cover: makeFixture(generateStickerPng(240, 240, { bodyColor: cream, accentColor: peach }), 240, 240, 'cover.png'),
    icon: makeFixture(generateStickerPng(120, 120, { bodyColor: honey, accentColor: persimmon }), 120, 120, 'icon.png'),
    reward_guide: makeFixture(generateStickerPng(300, 160, { bodyColor: mint, accentColor: persimmon, bgColor: warmBg }), 300, 160, 'reward_guide.png'),
    reward_thanks: makeFixture(generateStickerPng(240, 240, { bodyColor: sky, accentColor: peach, bgColor: warmBg }), 240, 240, 'reward_thanks.png'),
    avatar: makeFixture(generateStickerPng(200, 200, { bodyColor: cream, accentColor: persimmon, bgColor: warmBg }), 200, 200, 'avatar.png'),
  };

  const zipBytes = buildValidZip([
    {
      name: 'manifest.json',
      data: Buffer.from(
        JSON.stringify(
          {
            pack: 'mochi-cat-vol1',
            count: 4,
            platform: 'wechat',
            generated_by: 'sticker-foundry-mock',
          },
          null,
          2,
        ),
        'utf8',
      ),
    },
    { name: 'guide.md', data: Buffer.from('# Mochi Cat Vol.1 Upload Guide\n\nReady for submission.\n', 'utf8') },
    { name: 'stickers/01_roger.png', data: stickerPass.bytes },
    { name: 'stickers/02_cheer.png', data: stickerWarn.bytes },
    { name: 'art/cover.png', data: staticArt.cover.bytes },
    { name: 'art/icon.png', data: staticArt.icon.bytes },
  ]);

  cachedBundle = {
    masterPrimary,
    masterAltA,
    masterAltB,
    styleRef,
    stickerPass,
    stickerWarn,
    stickerV2,
    stickerMorning,
    keyframeOptionA,
    keyframeOptionB,
    atlas480,
    nocap480,
    staticArt,
    exportZip: {
      bytes: zipBytes,
      sha256: createHash('sha256').update(zipBytes).digest('hex'),
      filename: 'mochi-cat-vol1-release.zip',
    },
  };

  return cachedBundle;
}
