export class OutputRingBuffer {
  private readonly bytes: Buffer;
  private start = 0;
  private size = 0;

  constructor(private readonly maxBytes = 64 * 1024) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid buffer capacity");
    this.bytes = Buffer.alloc(maxBytes);
  }

  get byteLength() { return this.size; }

  clear() {
    this.start = this.size = 0;
  }

  append(chunk: string) {
    if (!chunk || !this.maxBytes) return;
    const input = Buffer.from(chunk).subarray(-this.maxBytes);
    const end = (this.start + this.size) % this.maxBytes;
    const first = input.copy(this.bytes, end);
    input.copy(this.bytes, 0, first);
    const overflow = Math.max(0, this.size + input.length - this.maxBytes);
    this.size += input.length - overflow;
    this.start = (this.start + overflow) % this.maxBytes;
    // Discard continuation bytes if eviction split a UTF-8 code point.
    while (this.size && (this.bytes[this.start] & 0xc0) === 0x80) {
      this.start = (this.start + 1) % this.maxBytes;
      this.size--;
    }
  }

  getSnapshot(): string {
    const end = this.start + this.size;
    if (end <= this.maxBytes) return this.bytes.toString("utf8", this.start, end);
    return Buffer.concat([this.bytes.subarray(this.start), this.bytes.subarray(0, end - this.maxBytes)])
      .toString("utf8");
  }
}
