// Fastest Phone Normalizer: one pass over the input bytes.
// Digits are written speculatively into the output buffer as each
// line is scanned (the first eight are also kept aside, which is
// all the decision below ever looks at). A valid line then needs
// at most two short deletions in place: an international prefix
// and a trunk 0. An invalid line is overwritten with INVALID.
// Calling codes are decided by a packed table indexed by the
// first three digits, so no strings are built per line.

const fs = process.getBuiltinModule("node:fs");

// Calling-code table from the rules: code, trunk flag (1 = a single
// trunk 0 after the code is dropped), and a bit mask of the allowed
// national-number lengths (bit L set means length L is allowed).
const CODES = [
  1, 0, 1024, 20, 1, 1792, 27, 1, 512, 30, 0, 1024, 31, 1, 512,
  32, 1, 768, 33, 1, 512, 34, 0, 512, 39, 0, 4032, 40, 1, 512,
  41, 1, 512, 44, 1, 1536, 45, 0, 256, 46, 1, 896, 47, 0, 256,
  48, 0, 512, 49, 1, 4032, 51, 1, 768, 52, 0, 1024, 55, 1, 3072,
  56, 0, 512, 60, 1, 1792, 61, 1, 512, 64, 1, 1792, 65, 0, 256,
  66, 1, 768, 81, 1, 1536, 82, 1, 1792, 84, 1, 1536, 86, 1, 3072,
  90, 1, 1024, 91, 1, 1024, 92, 1, 1536, 94, 1, 512, 212, 1, 512,
  234, 1, 1280, 254, 1, 512, 351, 0, 512, 353, 1, 896, 380, 1, 512,
  420, 0, 512, 852, 0, 256, 886, 1, 768, 966, 1, 512, 971, 1, 768,
  972, 1, 768,
];

// Packed lookup by the first three digits of the calling-code part.
// Value bits: 0-1 code length, 2 trunk flag, 3-14 length mask,
// 15 national number may begin with 0 (Italy), 16 first national
// digit must be 2-9 (North American plan). Zero means no such code.
// No code in the table begins with another, so filling every
// completion of a short code can never collide with a longer one.
const LOOKUP = new Int32Array(1000);
for (let i = 0; i < CODES.length; i += 3) {
  const code = CODES[i];
  const codeLen = code < 10 ? 1 : code < 100 ? 2 : 3;
  const span = codeLen === 1 ? 100 : codeLen === 2 ? 10 : 1;
  let packed = codeLen | (CODES[i + 1] << 2) | (CODES[i + 2] << 3);
  if (code === 39) packed |= 1 << 15;
  if (code === 1) packed |= 1 << 16;
  const base = code * span;
  for (let k = 0; k < span; k++) LOOKUP[base + k] = packed;
}

// Byte classes for everything that is not a digit, a space or LF:
// 1 = noise, 2 = '+', 3 = a letter or '#' (an extension tail may
// start), 0 = anything else, which makes the line INVALID.
const CLASS = new Uint8Array(256);
for (const b of [9, 13, 32, 40, 41, 45, 46, 47]) CLASS[b] = 1;
CLASS[43] = 2;
CLASS[35] = 3;
for (let b = 65; b <= 90; b++) CLASS[b] = 3;
for (let b = 97; b <= 122; b++) CLASS[b] = 3;

// Validate an extension tail starting at buf[i] (a letter or '#')
// inside the line that ends at buf[end] (the LF, or end of input).
// Markers: x, ext, ext., extension, # in any letter case; then
// blanks, 1 to 6 digits, blanks, and the end of the line.
function extensionOk(buf, i, end) {
  let j;
  const first = buf[i] | 32;
  if (buf[i] === 35 || first === 120) {
    j = i + 1; // '#' or 'x'
  } else if (
    first === 101 && // 'e'
    i + 2 < end &&
    (buf[i + 1] | 32) === 120 && // 'x'
    (buf[i + 2] | 32) === 116 // 't'
  ) {
    j = i + 3;
    if (j < end && buf[j] === 46) {
      j++; // "ext."
    } else if (j < end && (buf[j] | 32) === 101) {
      // "extension": the remaining letters must be "nsion".
      if (
        j + 5 >= end ||
        (buf[j + 1] | 32) !== 110 ||
        (buf[j + 2] | 32) !== 115 ||
        (buf[j + 3] | 32) !== 105 ||
        (buf[j + 4] | 32) !== 111 ||
        (buf[j + 5] | 32) !== 110
      ) {
        return false;
      }
      j += 6;
    }
  } else {
    return false;
  }
  while (j < end && (buf[j] === 32 || buf[j] === 9)) j++;
  let count = 0;
  while (j < end && buf[j] >= 48 && buf[j] <= 57) {
    j++;
    count++;
  }
  if (count < 1 || count > 6) return false;
  while (j < end && (buf[j] === 32 || buf[j] === 9)) j++;
  if (j < end && buf[j] === 13) j++; // CR of a CR LF line end
  return j === end;
}

const inDir = process.env.MAKEFUN_INPUT_DIR || "/input";
const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
const names = fs.readdirSync(inDir);
let inName = names[0];
for (let i = 0; i < names.length; i++) {
  if (names[i].endsWith(".in")) {
    inName = names[i];
    break;
  }
}
const buf = fs.readFileSync(inDir + "/" + inName);
const len = buf.length;

// The longest answer per input byte is INVALID plus LF for an
// empty line: 8 bytes out for 1 byte in. Allocating that bound
// once means the scan never checks for room. The buffer is
// uninitialized and only the written part is ever read back.
const out = Buffer.allocUnsafe(len * 8 + 1024);
let outPos = 0;
const head = new Uint8Array(8); // first eight digit bytes of a line

let i = 0;
while (i < len) {
  let n = 0;
  let plus = 0;
  let bad = 0;
  const lineOut = outPos;
  out[outPos++] = 43; // speculative '+', overwritten if INVALID

  // Scan the number part of this line once.
  scan: while (i < len) {
    const b = buf[i];
    if (b >= 48 && b <= 57) {
      do {
        const d = buf[i++];
        if (n < 8) head[n] = d;
        n++;
        out[outPos++] = d;
      } while (i < len && buf[i] >= 48 && buf[i] <= 57);
    } else if (b === 32) {
      i++;
    } else if (b === 10) {
      i++;
      break;
    } else {
      const cls = CLASS[b];
      if (cls === 1) {
        i++; // noise
      } else if (cls === 2) {
        if (plus || n > 0) bad = 1; // a second '+', or a digit before it
        plus = 1;
        i++;
      } else if (cls === 3) {
        let end = buf.indexOf(10, i);
        if (end < 0) end = len;
        if (!extensionOk(buf, i, end)) bad = 1;
        i = end < len ? end + 1 : len;
        break scan;
      } else {
        bad = 1;
        const end = buf.indexOf(10, i);
        i = end < 0 ? len : end + 1;
        break scan;
      }
    }
  }

  // Steps 3 to 6: find where the calling code starts, if anywhere.
  // The decision only ever reads head[0..7]: a prefix is at most
  // three digits, a calling code at most three more, and the first
  // national digit (after a possible trunk 0) is the eighth.
  let start = -1;
  if (!bad && n > 0) {
    if (plus) {
      start = 0;
    } else if (head[0] === 48) {
      if (n >= 2 && head[1] === 48) start = 2; // 00 prefix
      else if (n >= 3 && head[1] === 49 && head[2] === 49) start = 3;
    } else if (n === 10 && head[0] >= 50) {
      // Ten digits, no prefix: a North American national number.
      // Insert the calling code 1 after the speculative '+'.
      out.copyWithin(lineOut + 2, lineOut + 1, outPos);
      out[lineOut + 1] = 49;
      outPos++;
      out[outPos++] = 10;
      continue;
    } else {
      start = 0;
    }
  }

  let skipAt = -1; // digit index to skip (a dropped trunk 0)
  let valid = 0;
  if (start >= 0 && n - start >= 8) {
    const packed =
      LOOKUP[
        (head[start] - 48) * 100 +
          (head[start + 1] - 48) * 10 +
          (head[start + 2] - 48)
      ];
    if (packed !== 0) {
      let nat = start + (packed & 3);
      if ((packed & 4) !== 0 && head[nat] === 48) {
        skipAt = nat;
        nat++;
      }
      const natLen = n - nat;
      const firstDigit = head[nat];
      if (
        natLen <= 11 &&
        ((packed >> 3) & (1 << natLen)) !== 0 &&
        (firstDigit !== 48 || (packed & (1 << 15)) !== 0) &&
        ((packed & (1 << 16)) === 0 || firstDigit >= 50)
      ) {
        valid = 1;
      }
    }
  }

  if (valid) {
    if (start > 0) {
      // Delete the 00 or 011 prefix digits after the '+'.
      out.copyWithin(lineOut + 1, lineOut + 1 + start, outPos);
      outPos -= start;
    }
    if (skipAt >= 0) {
      const p = lineOut + 1 + (skipAt - start);
      out.copyWithin(p, p + 1, outPos);
      outPos--;
    }
    out[outPos++] = 10;
  } else {
    out[lineOut] = 73; // I
    out[lineOut + 1] = 78; // N
    out[lineOut + 2] = 86; // V
    out[lineOut + 3] = 65; // A
    out[lineOut + 4] = 76; // L
    out[lineOut + 5] = 73; // I
    out[lineOut + 6] = 68; // D
    out[lineOut + 7] = 10;
    outPos = lineOut + 8;
  }
}

const outPath = outDir + "/" + inName.slice(0, -3) + ".out";
try {
  fs.writeFileSync(outPath, out.subarray(0, outPos));
} catch {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outPath, out.subarray(0, outPos));
}
