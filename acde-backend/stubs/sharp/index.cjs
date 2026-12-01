'use strict';
const fs = require('node:fs');

function toBufferSync(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === 'string' && fs.existsSync(input)) {
    return fs.readFileSync(input);
  }
  return Buffer.alloc(0);
}

function detectImageMeta(buf) {
  let format = 'png';
  let width = 1;
  let height = 1;

  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    format = 'png';
    width = buf.readUInt32BE(16) || 1;
    height = buf.readUInt32BE(20) || 1;
  } else if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    format = 'gif';
    width = buf.readUInt16LE(6) || 1;
    height = buf.readUInt16LE(8) || 1;
  } else if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    format = 'webp';
    if (buf.length >= 30 && buf.toString('ascii', 12, 16) === 'VP8 ') {
      width = (buf.readUInt16LE(26) & 0x3fff) || 1;
      height = (buf.readUInt16LE(28) & 0x3fff) || 1;
    }
  } else if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    format = 'jpeg';
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1];
      const segLen = buf.readUInt16BE(offset + 2);
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        height = buf.readUInt16BE(offset + 5) || 1;
        width = buf.readUInt16BE(offset + 7) || 1;
        break;
      }
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
  }

  return {
    format,
    width,
    height,
    channels: 4,
    premultiplied: false,
    size: buf.length,
    density: 72,
    hasAlpha: format === 'png' || format === 'webp' || format === 'gif',
  };
}

function sharp(input) {
  const buf = toBufferSync(input);
  const meta = detectImageMeta(buf);

  const instance = {
    async metadata() {
      return { ...meta };
    },
    async stats() {
      return { channels: [], isOpaque: !meta.hasAlpha };
    },
    resize() { return instance; },
    rotate() { return instance; },
    flip() { return instance; },
    flop() { return instance; },
    sharpen() { return instance; },
    median() { return instance; },
    blur() { return instance; },
    flatten() { return instance; },
    gamma() { return instance; },
    negate() { return instance; },
    normalise() { return instance; },
    normalize() { return instance; },
    clahe() { return instance; },
    convolve() { return instance; },
    threshold() { return instance; },
    boolean() { return instance; },
    linear() { return instance; },
    recomb() { return instance; },
    modulate() { return instance; },
    tint() { return instance; },
    greyscale() { return instance; },
    grayscale() { return instance; },
    toColourspace() { return instance; },
    toColorspace() { return instance; },
    removeAlpha() { return instance; },
    ensureAlpha() { return instance; },
    extractChannel() { return instance; },
    joinChannel() { return instance; },
    bandbool() { return instance; },
    extract() { return instance; },
    trim() { return instance; },
    extend() { return instance; },
    composite() { return instance; },
    withMetadata() { return instance; },
    keepMetadata() { return instance; },
    keepExif() { return instance; },
    keepIccProfile() { return instance; },
    failOnError() { return instance; },
    limitInputPixels() { return instance; },
    png() { return instance; },
    jpeg() { return instance; },
    jpg() { return instance; },
    webp() { return instance; },
    gif() { return instance; },
    avif() { return instance; },
    heif() { return instance; },
    tiff() { return instance; },
    raw() { return instance; },
    toFormat() { return instance; },
    clone() { return sharp(buf); },
    async toBuffer(options) {
      if (options && options.resolveWithObject) {
        return { data: buf, info: { ...meta } };
      }
      return buf;
    },
    async toFile(filePath) {
      fs.writeFileSync(filePath, buf);
      return { ...meta };
    },
  };
  return instance;
}

sharp.cache = () => ({ memory: { current: 0, high: 0, max: 0 }, files: { current: 0, max: 0 }, items: { current: 0, max: 0 } });
sharp.concurrency = () => 1;
sharp.counters = () => ({ queue: 0, process: 0 });
sharp.simd = () => false;
sharp.format = {
  png: { id: 'png', input: { buffer: true, file: true }, output: { buffer: true, file: true } },
  jpeg: { id: 'jpeg', input: { buffer: true, file: true }, output: { buffer: true, file: true } },
  webp: { id: 'webp', input: { buffer: true, file: true }, output: { buffer: true, file: true } },
  gif: { id: 'gif', input: { buffer: true, file: true }, output: { buffer: true, file: true } },
};
sharp.versions = { vips: '0.0.0-js-fallback' };
sharp.default = sharp;

module.exports = sharp;
