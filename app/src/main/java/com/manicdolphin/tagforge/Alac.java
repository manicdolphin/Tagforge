package com.manicdolphin.tagforge;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.util.ArrayList;

/**
 * Apple Lossless (ALAC) in an MP4/M4A file: our own reader and decoder, so conversion does not depend on
 * the phone's own decoders (some phones report ALAC as "audio/unknown").
 * Follows Apple's open-source ALAC decoder (Apache 2.0). Mono and stereo elements, 16/20/24/32-bit.
 */
public final class Alac implements AutoCloseable {
    public final int sampleRate, channels, bitDepth, frameLength;
    public final long totalSamples;
    private final int pb, mb, kb;
    private final RandomAccessFile raf;
    private final long[] offsets;
    private final int[] sizes;
    private int next = 0;
    private byte[] pkt = new byte[0];

    // ------------------------------------------------------------------ MP4 boxes
    private static final class Box { final String type; final long start, end; Box(String t, long s, long e) { type = t; start = s; end = e; } }

    private static Box find(RandomAccessFile r, long from, long to, String type) throws IOException {
        long p = from;
        while (p + 8 <= to) {
            r.seek(p);
            long size = r.readInt() & 0xFFFFFFFFL;
            byte[] t = new byte[4]; r.readFully(t);
            long hdr = 8;
            if (size == 1) { size = r.readLong(); hdr = 16; }
            else if (size == 0) size = to - p;
            if (size < hdr) return null;
            String ty = new String(t, "ISO-8859-1");
            if (ty.equals(type)) return new Box(ty, p + hdr, Math.min(p + size, to));
            p += size;
        }
        return null;
    }

    private static Box path(RandomAccessFile r, Box in, String... types) throws IOException {
        Box b = in;
        for (String t : types) { b = find(r, b.start, b.end, t); if (b == null) return null; }
        return b;
    }

    /** The sample table (stbl) of the first sound track, or null. */
    private static Box soundStbl(RandomAccessFile r) throws IOException {
        Box moov = find(r, 0, r.length(), "moov");
        if (moov == null) return null;
        long p = moov.start;
        while (true) {
            Box trak = find(r, p, moov.end, "trak");
            if (trak == null) return null;
            p = trak.end;
            Box hdlr = path(r, trak, "mdia", "hdlr");
            if (hdlr == null) continue;
            r.seek(hdlr.start + 8);
            byte[] h = new byte[4]; r.readFully(h);
            if (!new String(h, "ISO-8859-1").equals("soun")) continue;
            return path(r, trak, "mdia", "minf", "stbl");
        }
    }

    /** The codec four-cc of the file's audio, e.g. "alac" or "mp4a"; null if it can't be read. */
    public static String codecOf(File f) {
        try (RandomAccessFile r = new RandomAccessFile(f, "r")) {
            Box stbl = soundStbl(r);
            if (stbl == null) return null;
            Box stsd = find(r, stbl.start, stbl.end, "stsd");
            if (stsd == null) return null;
            r.seek(stsd.start + 8 + 4);
            byte[] t = new byte[4]; r.readFully(t);
            return new String(t, "ISO-8859-1");
        } catch (Exception e) { return null; }
    }

    public Alac(File f) throws IOException {
        raf = new RandomAccessFile(f, "r");
        try {
            Box stbl = soundStbl(raf);
            if (stbl == null) throw new IOException("No audio track found");
            Box stsd = find(raf, stbl.start, stbl.end, "stsd");
            if (stsd == null) throw new IOException("No sample description");
            // stsd: version/flags(4) count(4), then the 'alac' sample entry: 28 bytes of audio sample entry, then an 'alac' child box
            Box entry = find(raf, stsd.start + 8, stsd.end, "alac");
            if (entry == null) throw new IOException("Not an Apple Lossless file");
            Box cfg = find(raf, entry.start + 28, entry.end, "alac");
            if (cfg == null) throw new IOException("Apple Lossless settings missing");
            raf.seek(cfg.start + 4); // version/flags
            frameLength = raf.readInt();
            raf.readUnsignedByte(); // compatible version
            bitDepth = raf.readUnsignedByte();
            pb = raf.readUnsignedByte(); mb = raf.readUnsignedByte(); kb = raf.readUnsignedByte();
            channels = raf.readUnsignedByte();
            raf.readUnsignedShort(); raf.readInt(); raf.readInt(); // maxRun, maxFrameBytes, avgBitRate
            sampleRate = raf.readInt();
            if (channels < 1 || channels > 8 || frameLength <= 0 || frameLength > 1 << 20 || (bitDepth != 16 && bitDepth != 20 && bitDepth != 24 && bitDepth != 32))
                throw new IOException("Unusual Apple Lossless settings (" + bitDepth + "-bit, " + channels + " channels)");

            // sample sizes
            Box stsz = find(raf, stbl.start, stbl.end, "stsz");
            if (stsz == null) throw new IOException("No sample sizes");
            raf.seek(stsz.start + 4);
            int fixed = raf.readInt(), count = raf.readInt();
            sizes = new int[count];
            if (fixed != 0) java.util.Arrays.fill(sizes, fixed);
            else { byte[] b = new byte[count * 4]; raf.readFully(b); for (int i = 0; i < count; i++) sizes[i] = be32(b, i * 4); }
            // chunk offsets
            long[] chunks;
            Box stco = find(raf, stbl.start, stbl.end, "stco");
            Box co64 = stco == null ? find(raf, stbl.start, stbl.end, "co64") : null;
            if (stco != null) { raf.seek(stco.start + 4); int n = raf.readInt(); byte[] b = new byte[n * 4]; raf.readFully(b); chunks = new long[n]; for (int i = 0; i < n; i++) chunks[i] = be32(b, i * 4) & 0xFFFFFFFFL; }
            else if (co64 != null) { raf.seek(co64.start + 4); int n = raf.readInt(); chunks = new long[n]; for (int i = 0; i < n; i++) chunks[i] = raf.readLong(); }
            else throw new IOException("No chunk offsets");
            // samples per chunk
            Box stsc = find(raf, stbl.start, stbl.end, "stsc");
            if (stsc == null) throw new IOException("No sample-to-chunk table");
            raf.seek(stsc.start + 4);
            int ne = raf.readInt();
            int[] first = new int[ne], per = new int[ne];
            for (int i = 0; i < ne; i++) { first[i] = raf.readInt(); per[i] = raf.readInt(); raf.readInt(); }
            offsets = new long[count];
            int s = 0;
            for (int e = 0; e < ne && s < count; e++) {
                int c0 = first[e] - 1, c1 = e + 1 < ne ? first[e + 1] - 1 : chunks.length;
                for (int c = c0; c < c1 && c < chunks.length && s < count; c++) {
                    long off = chunks[c];
                    for (int k = 0; k < per[e] && s < count; k++) { offsets[s] = off; off += sizes[s]; s++; }
                }
            }
            if (s < count) throw new IOException("Sample tables don't add up");
            // length: from the media header if present
            long total = (long) count * frameLength;
            Box mdhd = null;
            try {
                Box moov = find(raf, 0, raf.length(), "moov");
                // stbl sits in mdia/minf; find mdhd in the same mdia by scanning for the trak whose stbl we used
                long p = moov.start;
                while (true) {
                    Box trak = find(raf, p, moov.end, "trak"); if (trak == null) break; p = trak.end;
                    if (stbl.start >= trak.start && stbl.end <= trak.end) { mdhd = path(raf, trak, "mdia", "mdhd"); break; }
                }
                if (mdhd != null) {
                    raf.seek(mdhd.start);
                    int ver = raf.readUnsignedByte(); raf.skipBytes(3);
                    long ts, dur;
                    if (ver == 1) { raf.skipBytes(16); ts = raf.readInt() & 0xFFFFFFFFL; dur = raf.readLong(); }
                    else { raf.skipBytes(8); ts = raf.readInt() & 0xFFFFFFFFL; dur = raf.readInt() & 0xFFFFFFFFL; }
                    if (ts > 0 && dur > 0) total = ts == sampleRate ? dur : Math.round(dur * (double) sampleRate / ts);
                }
            } catch (Exception ignore) { }
            totalSamples = total;
        } catch (IOException e) { raf.close(); throw e; }
    }

    private static int be32(byte[] b, int p) { return ((b[p] & 0xFF) << 24) | ((b[p + 1] & 0xFF) << 16) | ((b[p + 2] & 0xFF) << 8) | (b[p + 3] & 0xFF); }

    @Override public void close() throws IOException { raf.close(); }

    // ------------------------------------------------------------------ bits
    private byte[] buf; private int bitPos, bitEnd;

    private int readBits(int n) { // n <= 32, MSB first
        if (n == 0) return 0;
        if (bitPos + n > bitEnd) throw new IllegalStateException("Damaged Apple Lossless frame");
        long v = 0;
        int need = n;
        while (need > 0) {
            int byteI = bitPos >>> 3, bitI = bitPos & 7;
            int avail = 8 - bitI;
            int take = Math.min(avail, need);
            int bits = ((buf[byteI] & 0xFF) >>> (avail - take)) & ((1 << take) - 1);
            v = (v << take) | bits;
            need -= take; bitPos += take;
        }
        return (int) v;
    }
    private int peekBits(int n) { int p = bitPos; int saved = bitEnd; int v; if (bitPos + n > bitEnd) { int have = bitEnd - bitPos; v = readBits(have) << (n - have); } else v = readBits(n); bitPos = p; bitEnd = saved; return v; }
    private int readSigned(int n) { int v = readBits(n); return n == 32 ? v : (v << (32 - n)) >> (32 - n); }
    private static int signExtend(int v, int bits) { return bits >= 32 ? v : (v << (32 - bits)) >> (32 - bits); }

    // ------------------------------------------------------------------ decoding
    private int[][] err;     // per channel residual / output
    private int[][] extra;   // low bits stored separately ("bytes shifted")

    /** Decodes the next packet into out[ch][0..n); returns n, or -1 at the end. out must hold frameLength per channel. */
    public int next(int[][] out) throws IOException {
        if (next >= sizes.length) return -1;
        int size = sizes[next];
        if (pkt.length < size + 8) pkt = new byte[size + 8];
        raf.seek(offsets[next]); raf.readFully(pkt, 0, size);
        next++;
        buf = pkt; bitPos = 0; bitEnd = size * 8;
        if (err == null) { err = new int[2][frameLength]; extra = new int[2][frameLength]; }
        int ch = 0, frames = frameLength;
        while (bitEnd - bitPos >= 3) {
            int tag = readBits(3);
            if (tag == 7) break; // END
            switch (tag) {
                case 0: case 3: case 1: { // SCE, LFE, CPE
                    int nch = tag == 1 ? 2 : 1;
                    if (ch + nch > channels) throw new IllegalStateException("More audio channels than the file says");
                    frames = element(nch, out, ch, frames);
                    ch += nch;
                    break;
                }
                case 4: { // DSE: data stream, skip
                    readBits(4);
                    boolean align = readBits(1) != 0;
                    int count = readBits(8); if (count == 255) count += readBits(8);
                    if (align) bitPos = (bitPos + 7) & ~7;
                    bitPos += count * 8;
                    break;
                }
                case 6: { // FIL: fill, skip
                    int count = readBits(4); if (count == 15) count += readBits(8) - 1;
                    bitPos += count * 8;
                    break;
                }
                default: throw new IllegalStateException("Unsupported Apple Lossless element " + tag);
            }
        }
        return frames;
    }

    private int element(int nch, int[][] out, int ch0, int frames) {
        readBits(4);  // element instance tag
        readBits(12); // unused
        boolean partial = readBits(1) != 0;
        int shifted = readBits(2);       // bytes stored uncompressed below the compressed part
        boolean uncompressed = readBits(1) != 0;
        int n = partial ? readBits(32) : frameLength;
        if (n <= 0 || n > frameLength) throw new IllegalStateException("Damaged Apple Lossless frame size");
        int extraBits = shifted * 8;
        int mixBits = 0, mixRes = 0;
        if (!uncompressed) {
            mixBits = readBits(8); mixRes = (byte) readBits(8);
            int[] mode = new int[nch], quant = new int[nch], pbf = new int[nch], order = new int[nch];
            int[][] coefs = new int[nch][];
            for (int c = 0; c < nch; c++) {
                mode[c] = readBits(4); quant[c] = readBits(4); pbf[c] = readBits(3); order[c] = readBits(5);
                coefs[c] = new int[order[c]];
                for (int i = 0; i < order[c]; i++) coefs[c][i] = (short) readBits(16);
            }
            if (extraBits > 0) for (int i = 0; i < n; i++) for (int c = 0; c < nch; c++) extra[c][i] = readBits(extraBits);
            int bps = bitDepth - extraBits + nch - 1;
            for (int c = 0; c < nch; c++) {
                rice(err[c], n, bps, pbf[c] * pb / 4);
                if (mode[c] == 15) predict(err[c], n, bps, null, 31, 0);
                else if (mode[c] != 0) throw new IllegalStateException("Unsupported Apple Lossless prediction " + mode[c]);
                predict(err[c], n, bps, coefs[c], order[c], quant[c]);
            }
        } else {
            for (int i = 0; i < n; i++) for (int c = 0; c < nch; c++) err[c][i] = readSigned(bitDepth);
            extraBits = 0;
        }
        if (nch == 2 && mixRes != 0) {
            int[] a = err[0], b = err[1];
            for (int i = 0; i < n; i++) {
                int u = a[i], v = b[i];
                u -= (v * mixRes) >> mixBits;
                v += u;
                a[i] = v; b[i] = u; // left, right
            }
        }
        for (int c = 0; c < nch; c++) {
            int[] o = out[ch0 + c], e = err[c], x = extra[c];
            if (extraBits > 0) for (int i = 0; i < n; i++) o[i] = (e[i] << extraBits) | x[i];
            else System.arraycopy(e, 0, o, 0, n);
        }
        return n;
    }

    /** Adaptive Golomb-Rice residuals. */
    private void rice(int[] o, int n, int bps, int histMult) {
        int history = mb, signMod = 0;
        for (int i = 0; i < n; i++) {
            int k = Math.min(31 - Integer.numberOfLeadingZeros((history >>> 9) + 3), kb);
            int x = scalar(k, bps) + signMod;
            signMod = 0;
            o[i] = (x >>> 1) ^ -(x & 1);
            if (Integer.compareUnsigned(x, 0xFFFF) > 0) history = 0xFFFF;
            else history += x * histMult - ((history * histMult) >> 9);
            if (history < 128 && i + 1 < n) {
                int k2 = Math.min(7 - (history == 0 ? 0 : 31 - Integer.numberOfLeadingZeros(history)) + ((history + 16) >> 6), kb);
                int block = scalar(k2, 16);
                if (block > 0) {
                    if (block >= n - i) throw new IllegalStateException("Damaged Apple Lossless zero run");
                    java.util.Arrays.fill(o, i + 1, i + 1 + block, 0);
                    i += block;
                }
                if (block <= 0xFFFF) signMod = 1;
                history = 0;
            }
        }
    }

    private int scalar(int k, int bps) {
        int x = 0;
        while (x < 9 && readBits(1) == 1) x++;
        if (x > 8) return readBits(bps);
        if (k != 1) {
            int extra = peekBits(k);
            x = (x << k) - x;
            if (extra > 1) { x += extra - 1; bitPos += k; }
            else bitPos += k - 1;
        }
        return x;
    }

    /** Adaptive FIR prediction, in place: residuals in, samples out. */
    private static void predict(int[] b, int n, int bps, int[] coefs, int order, int quant) {
        if (n <= 1) return;
        if (order == 0) return;
        if (order == 31) { for (int i = 1; i < n; i++) b[i] = signExtend(b[i - 1] + b[i], bps); return; }
        int[] c = new int[order];
        for (int j = 0; j < order; j++) c[j] = coefs[order - 1 - j]; // stored newest-first
        int i = 1;
        for (; i <= order && i < n; i++) b[i] = signExtend(b[i - 1] + b[i], bps);
        for (; i < n; i++) {
            int p = i - order;     // pred[j] = b[p + j], j < order
            int d = b[p - 1];
            int val = 0;
            for (int j = 0; j < order; j++) val += (b[p + j] - d) * c[j];
            val = (int) (((long) val + (1L << (quant - 1))) >> quant);
            int errVal = b[i];
            val += d + errVal;
            b[i] = signExtend(val, bps);
            int sign = Integer.signum(errVal);
            if (sign != 0) {
                for (int j = 0; j < order && errVal * sign > 0; j++) {
                    int v = d - b[p + j];
                    int s = Integer.signum(v) * sign;
                    c[j] -= s;
                    v *= s;
                    errVal -= (v >> quant) * (j + 1);
                }
            }
        }
        for (int j = 0; j < order; j++) coefs[order - 1 - j] = c[j];
    }
}
