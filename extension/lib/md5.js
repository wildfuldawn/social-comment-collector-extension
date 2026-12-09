/**
 * 标准 UTF-8 MD5（用于淘宝 mtop 签名与 B 站 WBI 签名）。
 */
export function md5(input) {
  const bytes = new TextEncoder().encode(String(input));
  const len = bytes.length;
  const wordsLen = (((len + 8) >>> 6) + 1) << 4;
  const words = new Uint32Array(wordsLen);
  for (let i = 0; i < len; i++) {
    words[i >>> 2] |= bytes[i] << ((i % 4) << 3);
  }
  words[len >>> 2] |= 0x80 << ((len % 4) << 3);
  const bitLen = len * 8;
  words[wordsLen - 2] = bitLen >>> 0;
  words[wordsLen - 1] = Math.floor(bitLen / 0x100000000) >>> 0;

  let a = 0x67452301;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  for (let i = 0; i < wordsLen; i += 16) {
    let A = a, B = b, C = c, D = d;
    for (let j = 0; j < 64; j++) {
      let F, g;
      if (j < 16) {
        F = (B & C) | (~B & D);
        g = j;
      } else if (j < 32) {
        F = (D & B) | (~D & C);
        g = (5 * j + 1) % 16;
      } else if (j < 48) {
        F = B ^ C ^ D;
        g = (3 * j + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * j) % 16;
      }
      const sum = (A + F + K[j] + words[i + g]) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + ((sum << S[j]) | (sum >>> (32 - S[j])))) >>> 0;
    }
    a = (a + A) >>> 0;
    b = (b + B) >>> 0;
    c = (c + C) >>> 0;
    d = (d + D) >>> 0;
  }

  const hex = (n) => {
    let s = '';
    for (let i = 0; i < 4; i++) {
      s += ((n >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    }
    return s;
  };
  return hex(a) + hex(b) + hex(c) + hex(d);
}
