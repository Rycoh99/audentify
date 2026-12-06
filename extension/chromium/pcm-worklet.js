/**
 * AudioWorkletProcessor that downmixes input channels to mono, resamples cleanly
 * from AudioContext native rate (e.g. 48 kHz / 44.1 kHz) to 16 kHz via
 * area-averaged decimation (anti-aliased), and posts 20ms (320-sample) Float32
 * frames + RMS energy back to the offscreen document.
 */

const TARGET_RATE = 16000;
const FRAME_SAMPLES = 320; // 20ms at 16 kHz

class PcmResamplerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_RATE;
    this.phase = 0;
    this.accum = 0;
    this.accumWeight = 0;

    this.outBuf = new Float32Array(FRAME_SAMPLES);
    this.outIdx = 0;

    this.rmsSumSq = 0;
    this.rmsCount = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) {
      return true;
    }

    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) {
      return true;
    }
    const chCount = input.length;
    const len = ch0.length;
    const ratio = this.ratio;

    for (let i = 0; i < len; i++) {
      // Downmix all channels to mono
      let sample = 0;
      for (let c = 0; c < chCount; c++) {
        sample += input[c][i] || 0;
      }
      sample /= chCount;

      this.rmsSumSq += sample * sample;
      this.rmsCount += 1;

      if (ratio <= 1.0001) {
        // Native 16 kHz or lower: emit directly (linear upsample if ever < 16 kHz)
        this.pushSample(sample);
      } else {
        // Area-averaged (boxcar) decimation: exact 3-sample average at 48k -> 16k,
        // fractional-boundary weighted average at 44.1k -> 16k.
        let remaining = 1.0;
        while (remaining > 1e-7) {
          const need = ratio - this.phase;
          const take = Math.min(remaining, need);
          this.accum += sample * take;
          this.accumWeight += take;
          this.phase += take;
          remaining -= take;

          if (this.phase >= ratio - 1e-7) {
            this.pushSample(this.accumWeight > 0 ? this.accum / this.accumWeight : 0);
            this.phase = 0;
            this.accum = 0;
            this.accumWeight = 0;
          }
        }
      }
    }

    return true;
  }

  pushSample(value) {
    this.outBuf[this.outIdx++] = value;
    if (this.outIdx >= FRAME_SAMPLES) {
      const rms = this.rmsCount > 0 ? Math.sqrt(this.rmsSumSq / this.rmsCount) : 0;
      const frame = this.outBuf;
      this.port.postMessage({ type: "pcm", frame, rms }, [frame.buffer]);
      this.outBuf = new Float32Array(FRAME_SAMPLES);
      this.outIdx = 0;
      this.rmsSumSq = 0;
      this.rmsCount = 0;
    }
  }
}

registerProcessor("pcm-resampler-processor", PcmResamplerProcessor);
