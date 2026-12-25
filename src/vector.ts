/**
 * 向量在 Float32Array 与 SQLite BLOB 之间的转换。
 * sqlite-vec 以本机字节序的 float32 原始字节存储向量；Node 支持的各平台均为小端。
 */

/** 把 Float32Array 转成可绑定到 SQLite 的 BLOB Buffer（共享底层内存，不复制）。 */
export function float32ToBlob(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

/** 把 SQLite 读出的向量字节复制为独立的 Float32Array。 */
export function blobToFloat32(blob: unknown, label = '向量'): Float32Array {
  if (!(blob instanceof Uint8Array)) {
    throw new Error(`${label}格式异常：期望 BLOB，实际为 ${typeof blob}`);
  }
  if (blob.byteLength % 4 !== 0) {
    throw new Error(`${label}字节长度 ${blob.byteLength} 不是 4 的倍数`);
  }
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}
