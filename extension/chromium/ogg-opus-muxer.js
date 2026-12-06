/**
 * Minimal pure-JS RFC 7845 / RFC 3533 Ogg Opus muxer.
 * Wraps raw Opus packets (e.g. from WebCodecs AudioEncoder) into a valid OggS stream.
 * Supports non-destructive snapshots so progressive recognition can send early clips
 * while recording continues.
 */

const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) {
      r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    }
    table[i] = r >>> 0;
  }
  return table;
})();

function oggCrc32(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function buildOpusHead({ channels = 1, preSkip = 312, inputSampleRate = 16000, outputGain = 0 } = {}) {
  const buf = new Uint8Array(19);
  const view = new DataView(buf.buffer);
  // Magic signature "OpusHead"
  buf.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0);
  buf[8] = 1; // version
  buf[9] = channels & 0xff;
  view.setUint16(10, preSkip & 0xffff, true);
  view.setUint32(12, inputSampleRate >>> 0, true);
  view.setInt16(16, outputGain, true);
  buf[18] = 0; // channel mapping family 0 (mono/stereo)
  return buf;
}

function buildOpusTags(vendor = "audentify") {
  const vendorBytes = new TextEncoder().encode(vendor);
  const buf = new Uint8Array(8 + 4 + vendorBytes.length + 4);
  const view = new DataView(buf.buffer);
  // Magic signature "OpusTags"
  buf.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0);
  view.setUint32(8, vendorBytes.length, true);
  buf.set(vendorBytes, 12);
  view.setUint32(12 + vendorBytes.length, 0, true); // 0 user comments
  return buf;
}

/**
 * Segment packets into Ogg lacing values (RFC 3533).
 * Each packet emits floor(len / 255) bytes of 255 followed by (len % 255).
 */
function buildLacingTable(packets) {
  const segments = [];
  for (const pkt of packets) {
    let rem = pkt.byteLength;
    while (rem >= 255) {
      segments.push(255);
      rem -= 255;
    }
    segments.push(rem);
  }
  return new Uint8Array(segments);
}

function buildOggPage({ headerType, granulePos, serial, pageSeq, packets }) {
  const lacing = buildLacingTable(packets);
  if (lacing.length > 255) {
    throw new Error(`Ogg page exceeds 255 segments (${lacing.length})`);
  }
  let bodyLen = 0;
  for (const pkt of packets) bodyLen += pkt.byteLength;

  const page = new Uint8Array(27 + lacing.length + bodyLen);
  const view = new DataView(page.buffer);

  // Capture pattern "OggS"
  page[0] = 0x4f;
  page[1] = 0x67;
  page[2] = 0x67;
  page[3] = 0x53;
  page[4] = 0; // stream_structure_version
  page[5] = headerType & 0xff;

  // 64-bit little-endian granule position (using BigInt to avoid 32-bit overflow)
  const gp = BigInt(granulePos);
  view.setUint32(6, Number(gp & 0xffffffffn), true);
  view.setUint32(10, Number((gp >> 32n) & 0xffffffffn), true);

  view.setUint32(14, serial >>> 0, true);
  view.setUint32(18, pageSeq >>> 0, true);
  view.setUint32(22, 0, true); // CRC placeholder
  page[26] = lacing.length;

  page.set(lacing, 27);
  let offset = 27 + lacing.length;
  for (const pkt of packets) {
    page.set(pkt, offset);
    offset += pkt.byteLength;
  }

  const crc = oggCrc32(page);
  view.setUint32(22, crc, true);
  return page;
}

export class OggOpusMuxer {
  constructor({ channels = 1, inputSampleRate = 16000, preSkip = 312, vendor = "audentify", serial } = {}) {
    this.channels = channels;
    this.inputSampleRate = inputSampleRate;
    this.preSkip = preSkip;
    this.vendor = vendor;
    this.serial = serial ?? ((Math.random() * 0xffffffff) >>> 0);
    this.opusHead = buildOpusHead({ channels, preSkip, inputSampleRate });
    this.opusTags = buildOpusTags(vendor);
    this.packets = []; // Array<{ data: Uint8Array, samples48k: number }>
    this.totalSamples48k = 0;
  }

  /**
   * Optional: adopt OpusHead emitted by WebCodecs decoderConfig.description if valid.
   * Ensures pre-skip matches the encoder's actual lookahead at 48 kHz.
   */
  setDecoderDescription(description) {
    if (!description) return;
    const bytes =
      description instanceof Uint8Array
        ? description
        : ArrayBuffer.isView(description)
          ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
          : new Uint8Array(description);
    if (bytes.byteLength < 19) return;
    // Check "OpusHead" magic
    if (
      bytes[0] === 0x4f &&
      bytes[1] === 0x70 &&
      bytes[2] === 0x75 &&
      bytes[3] === 0x73 &&
      bytes[4] === 0x48 &&
      bytes[5] === 0x65 &&
      bytes[6] === 0x61 &&
      bytes[7] === 0x64
    ) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const view = new DataView(copy.buffer);
      const descPreSkip = view.getUint16(10, true);
      // RFC 7845 specifies pre-skip in 48 kHz samples; keep valid non-zero value
      if (descPreSkip > 0) {
        this.preSkip = descPreSkip;
      }
      this.opusHead = copy;
    }
  }

  /**
   * Append one encoded Opus packet.
   * @param {Uint8Array} packetBytes Raw Opus frame bytes.
   * @param {number} durationUs Frame duration in microseconds (e.g. 20000 for 20ms).
   */
  addPacket(packetBytes, durationUs = 20000) {
    if (!packetBytes || packetBytes.byteLength === 0) return;
    const samples48k = Math.max(1, Math.round((durationUs * 48000) / 1_000_000));
    this.packets.push({ data: packetBytes, samples48k });
    this.totalSamples48k += samples48k;
  }

  get durationSeconds() {
    return this.totalSamples48k / 48000;
  }

  get packetCount() {
    return this.packets.length;
  }

  /**
   * Non-destructively serialize all accumulated packets into a valid finalized Ogg Opus file.
   * @param {number} [maxBytes=245760] Optional safety byte budget (public mode cap is 256 KB).
   */
  snapshot(maxBytes = 245760) {
    if (this.packets.length === 0) {
      return new Uint8Array(0);
    }

    const pages = [];
    let pageSeq = 0;

    // Page 0: BOS + OpusHead
    const headPage = buildOggPage({
      headerType: 0x02,
      granulePos: 0,
      serial: this.serial,
      pageSeq: pageSeq++,
      packets: [this.opusHead],
    });
    pages.push(headPage);

    // Page 1: OpusTags
    const tagsPage = buildOggPage({
      headerType: 0x00,
      granulePos: 0,
      serial: this.serial,
      pageSeq: pageSeq++,
      packets: [this.opusTags],
    });
    pages.push(tagsPage);

    let totalSize = headPage.byteLength + tagsPage.byteLength;

    // Group packets into audio pages (up to 25 packets or 200 lacing segments per page)
    const groups = [];
    let currentPkts = [];
    let currentSegs = 0;
    let runningGranule = 0;

    for (const pkt of this.packets) {
      const pktSegs = Math.floor(pkt.data.byteLength / 255) + 1;
      if (currentPkts.length > 0 && (currentPkts.length >= 25 || currentSegs + pktSegs > 200)) {
        groups.push({ packets: currentPkts, granulePos: runningGranule });
        currentPkts = [];
        currentSegs = 0;
      }
      currentPkts.push(pkt.data);
      currentSegs += pktSegs;
      runningGranule += pkt.samples48k;
    }
    if (currentPkts.length > 0) {
      groups.push({ packets: currentPkts, granulePos: runningGranule });
    }

    // Build audio pages while respecting maxBytes, marking the final emitted page with EOS (0x04)
    const audioPages = [];
    for (let i = 0; i < groups.length; i++) {
      const grp = groups[i];
      const isLast = i === groups.length - 1;
      const page = buildOggPage({
        headerType: isLast ? 0x04 : 0x00,
        granulePos: grp.granulePos,
        serial: this.serial,
        pageSeq: pageSeq++,
        packets: grp.packets,
      });

      if (audioPages.length > 0 && totalSize + page.byteLength > maxBytes) {
        // Re-emit previous last page with EOS flag set so stream stays cleanly terminated
        const prevGrp = groups[i - 1];
        const prevSeq = pageSeq - 2;
        const prevPage = audioPages.pop();
        totalSize -= prevPage.byteLength;
        const eosPage = buildOggPage({
          headerType: 0x04,
          granulePos: prevGrp.granulePos,
          serial: this.serial,
          pageSeq: prevSeq,
          packets: prevGrp.packets,
        });
        audioPages.push(eosPage);
        totalSize += eosPage.byteLength;
        break;
      }

      audioPages.push(page);
      totalSize += page.byteLength;
    }

    const out = new Uint8Array(totalSize);
    let offset = 0;
    for (const p of pages) {
      out.set(p, offset);
      offset += p.byteLength;
    }
    for (const p of audioPages) {
      out.set(p, offset);
      offset += p.byteLength;
    }
    return out;
  }
}
