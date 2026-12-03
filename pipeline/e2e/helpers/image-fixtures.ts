import sharp, { type Metadata } from "sharp";

// Valid 2x2 2-frame looping GIF89a (frame 1: red/blue, frame 2: blue/red)
// Header: GIF89a (47 49 46 38 39 61)
// LSD: 02 00 02 00 80 00 00 (2x2, GCT=1, 2 colors)
// GCT: FF 00 00 00 00 FF (red, blue)
// NETSCAPE2.0: 21 FF 0B 4E 45 54 53 43 41 50 45 32 2E 30 03 01 00 00 00
// GCE1 + ID1 + Data1 + GCE2 + ID2 + Data2 + Trailer (3B)
const TWO_FRAME_GIF89A_HEX =
  "474946383961" +
  "02000200800000" +
  "ff00000000ff" +
  "21ff0b4e45545343415045322e300301000000" +
  "21f904000a000000" +
  "2c000000000200020000" +
  "020304120500" +
  "21f904000a000000" +
  "2c000000000200020000" +
  "02034c000500" +
  "3b";

export async function createStaticPng(
  width: number,
  height: number,
  rgb: { r: number; g: number; b: number } = { r: 42, g: 128, b: 185 }
): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: rgb,
    },
  })
    .png()
    .toBuffer();
}

export async function createStaticJpeg(
  width: number,
  height: number,
  rgb: { r: number; g: number; b: number } = { r: 192, g: 80, b: 64 }
): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: rgb,
    },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
}

export function createAnimatedGif(): Buffer {
  return Buffer.from(TWO_FRAME_GIF89A_HEX, "hex");
}

export async function createAnimatedWebp(): Promise<Buffer> {
  const gifBuf = createAnimatedGif();
  return sharp(gifBuf, { animated: true }).webp({ quality: 80 }).toBuffer();
}

export function createCorruptImageBuffer(): Buffer {
  return Buffer.from("NOT_A_VALID_IMAGE_PAYLOAD_0000", "utf8");
}

export async function inspectImageBuffer(buf: Buffer): Promise<Metadata> {
  return sharp(buf, { animated: true }).metadata();
}
