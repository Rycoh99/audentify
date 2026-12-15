/**
 * Minimal pure-JS RFC 7845 / RFC 3533 Ogg Opus muxer for browser & Node.
 * Wraps raw Opus packets (e.g. from WebCodecs AudioEncoder) into a valid OggS stream.
 */
(function (root) {
  "use strict";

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
    buf.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
    buf[8] = 1;
    buf[9] = channels & 0xff;
    view.setUint16(10, preSkip & 0xffff, true);
    view.setUint32(12, inputSampleRate >>> 0, true);
    view.setInt16(16, outputGain, true);
    buf[18] = 0;
    return buf;
  }

  function buildOpusTags(vendor = "audentify") {
    const vendorBytes = new TextEncoder().encode(vendor);
    const buf = new Uint8Array(8 + 4 + vendorBytes.length + 4);
    const view = new DataView(buf.buffer);
    buf.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0); // "OpusTags"
    view.setUint32(8, vendorBytes.length, true);
    buf.set(vendorBytes, 12);
    view.setUint32(12 + vendorBytes.length, 0, true);
    return buf;
  }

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

    page[0] = 0x4f; // O
    page[1] = 0x67; // g
    page[2] = 0x67; // g
    page[3] = 0x53; // S
    page[4] = 0;
    page[5] = headerType & 0xff;

    const gp = BigInt(granulePos);
    view.setUint32(6, Number(gp & 0xffffffffn), true);
    view.setUint32(10, Number((gp >> 32n) & 0xffffffffn), true);

    view.setUint32(14, serial >>> 0, true);
    view.setUint32(18, pageSeq >>> 0, true);
    view.setUint32(22, 0, true);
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

  class OggOpusMuxer {
    constructor({ channels = 1, inputSampleRate = 16000, preSkip = 312, vendor = "audentify", serial } = {}) {
      this.channels = channels;
      this.inputSampleRate = inputSampleRate;
      this.preSkip = preSkip;
      this.vendor = vendor;
      this.serial = serial ?? ((Math.random() * 0xffffffff) >>> 0);
      this.opusHead = buildOpusHead({ channels, preSkip, inputSampleRate });
      this.opusTags = buildOpusTags(vendor);
      this.packets = [];
      this.totalSamples48k = 0;
    }

    setDecoderDescription(description) {
      if (!description) return;
      const bytes =
        description instanceof Uint8Array
          ? description
          : ArrayBuffer.isView(description)
            ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
            : new Uint8Array(description);
      if (bytes.byteLength < 19) return;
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
        if (descPreSkip > 0) {
          this.preSkip = descPreSkip;
        }
        this.opusHead = copy;
      }
    }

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

    snapshot(maxBytes = 245760) {
      if (this.packets.length === 0) {
        return new Uint8Array(0);
      }

      const pages = [];
      let pageSeq = 0;

      const headPage = buildOggPage({
        headerType: 0x02,
        granulePos: 0,
        serial: this.serial,
        pageSeq: pageSeq++,
        packets: [this.opusHead],
      });
      pages.push(headPage);

      const tagsPage = buildOggPage({
        headerType: 0x00,
        granulePos: 0,
        serial: this.serial,
        pageSeq: pageSeq++,
        packets: [this.opusTags],
      });
      pages.push(tagsPage);

      let totalSize = headPage.byteLength + tagsPage.byteLength;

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

  root.AudentifyOggOpusMuxer = OggOpusMuxer;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { OggOpusMuxer };
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
