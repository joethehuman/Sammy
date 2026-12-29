// Batch the mono input into ~50 ms messages. The output stays silent.
class DictationProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(Math.round(sampleRate / 20));
    this.length = 0;
    this.done = false;
    this.port.onmessage = () => {
      this.done = true;
      if (this.length) this.port.postMessage(this.samples.subarray(0, this.length));
      this.port.postMessage(null);
    };
  }

  process(inputs) {
    if (this.done) return false;
    const input = inputs[0][0];
    if (!input) return true;
    for (let offset = 0; offset < input.length;) {
      const count = Math.min(input.length - offset, this.samples.length - this.length);
      this.samples.set(input.subarray(offset, offset + count), this.length);
      offset += count;
      this.length += count;
      if (this.length === this.samples.length) {
        this.port.postMessage(this.samples);
        this.length = 0;
      }
    }
    return true;
  }
}

registerProcessor("dictation", DictationProcessor);
