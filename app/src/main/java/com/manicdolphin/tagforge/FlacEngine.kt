package com.manicdolphin.tagforge

import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/**
 * Lossless FLAC editing.
 * FLAC frames decode on their own, so a cut copies every untouched frame byte-for-byte (only its header is
 * renumbered) and re-encodes just the partial frames at the cut points. Frames touched by a fade or a volume
 * change are decoded, changed and re-encoded. Output always uses variable-blocksize numbering.
 */
object FlacEngine {

    class Index(
        val file: File, val size: Long, val mtime: Long,
        val sampleRate: Int, val channels: Int, val bps: Int, val samples: Long,
        val minBlock: Int, val maxBlock: Int,
        val streamInfo: ByteArray,                 // 34 bytes
        val blocks: List<Pair<Int, ByteArray>>,    // other metadata blocks (type, body)
        val count: Int,
        val offsets: LongArray,                    // count + 1 (last = end of audio)
        val first: LongArray,                      // count + 1 (last = total samples)
    ) {
        val kbps: Int get() = if (samples > 0) ((offsets[count] - offsets[0]) * 8.0 * sampleRate / samples / 1000).roundToInt() else 0
        fun comments(): Pair<String, List<String>> {
            val b = blocks.firstOrNull { it.first == 4 }?.second ?: return Pair("", emptyList())
            return parseComments(b)
        }
        val pictures: Int get() = blocks.count { it.first == 6 }
    }

    class Segment(val start: Long, val end: Long, val gainDb: Double, val fadeIn: Long, val fadeOut: Long,
                  val comments: List<String>?, val keepPictures: Boolean, val out: File)

    class Result(val file: File, val samples: Long, val bytes: Long, val copied: Int, val encoded: Int)

    // ------------------------------------------------------------------ random access reader
    private class Reader(f: File) : AutoCloseable {
        val raf = RandomAccessFile(f, "r")
        val len = raf.length()
        private val buf = ByteArray(1 shl 20)
        private var bufStart = -1L
        private var bufLen = 0
        fun at(p: Long): Int {
            if (p < bufStart || p >= bufStart + bufLen) {
                bufStart = p; raf.seek(p)
                bufLen = max(0, raf.read(buf, 0, buf.size))
                if (p >= len || bufLen == 0) return -1
            }
            return buf[(p - bufStart).toInt()].toInt() and 0xFF
        }
        fun read(p: Long, n: Int): ByteArray { val b = ByteArray(n); raf.seek(p); raf.readFully(b); return b }
        override fun close() = raf.close()
    }

    // ------------------------------------------------------------------ CRCs
    private val crc8T = IntArray(256).also { t -> for (i in 0 until 256) { var c = i; repeat(8) { c = if (c and 0x80 != 0) (c shl 1) xor 0x07 else c shl 1 }; t[i] = c and 0xFF } }
    private val crc16T = IntArray(256).also { t -> for (i in 0 until 256) { var c = i shl 8; repeat(8) { c = if (c and 0x8000 != 0) (c shl 1) xor 0x8005 else c shl 1 }; t[i] = c and 0xFFFF } }
    fun crc8(b: ByteArray, off: Int, n: Int): Int { var c = 0; for (i in off until off + n) c = crc8T[c xor (b[i].toInt() and 0xFF)]; return c }
    fun crc16(b: ByteArray, off: Int, n: Int): Int { var c = 0; for (i in off until off + n) c = ((c shl 8) xor crc16T[(c ushr 8) xor (b[i].toInt() and 0xFF)]) and 0xFFFF; return c }

    // ------------------------------------------------------------------ frame header
    class Header(val variable: Boolean, val blockSize: Int, val sampleRate: Int, val chanCode: Int, val bps: Int,
                 val number: Long, val length: Int, val bsCode: Int, val srCode: Int, val ssCode: Int,
                 val bsExtra: Int, val srExtra: Int) {
        val channels get() = if (chanCode < 8) chanCode + 1 else 2
    }

    private val SR_TABLE = intArrayOf(0, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000)
    private val SS_TABLE = intArrayOf(0, 8, 12, 0, 16, 20, 24, 32)

    /** Parse a frame header at byte position [p] via [get]; returns null unless valid (incl. CRC-8). */
    private fun parseHeader(get: (Int) -> Int, si: Index?, siRate: Int, siBps: Int): Header? {
        if (get(0) != 0xFF) return null
        val b1 = get(1); if (b1 and 0xFE != 0xF8) return null
        val variable = b1 and 1 == 1
        val b2 = get(2); val b3 = get(3)
        if (b2 < 0 || b3 < 0) return null
        val bsCode = b2 ushr 4; val srCode = b2 and 15
        val chanCode = b3 ushr 4; val ssCode = (b3 ushr 1) and 7
        if (bsCode == 0 || srCode == 15 || chanCode > 10 || ssCode == 3 || b3 and 1 != 0) return null
        // UTF-8 style coded number
        var p = 4
        val c0 = get(p++); if (c0 < 0) return null
        var n: Long; var more: Int
        when {
            c0 and 0x80 == 0 -> { n = c0.toLong(); more = 0 }
            c0 and 0xE0 == 0xC0 -> { n = (c0 and 0x1F).toLong(); more = 1 }
            c0 and 0xF0 == 0xE0 -> { n = (c0 and 0x0F).toLong(); more = 2 }
            c0 and 0xF8 == 0xF0 -> { n = (c0 and 0x07).toLong(); more = 3 }
            c0 and 0xFC == 0xF8 -> { n = (c0 and 0x03).toLong(); more = 4 }
            c0 and 0xFE == 0xFC -> { n = (c0 and 0x01).toLong(); more = 5 }
            c0 == 0xFE -> { n = 0; more = 6 }
            else -> return null
        }
        repeat(more) { val c = get(p++); if (c < 0 || c and 0xC0 != 0x80) return null; n = (n shl 6) or (c and 0x3F).toLong() }
        if (!variable && more > 5) return null
        var bsExtra = -1; var srExtra = -1
        val bs = when (bsCode) {
            1 -> 192
            in 2..5 -> 576 shl (bsCode - 2)
            6 -> { bsExtra = get(p++); bsExtra + 1 }
            7 -> { val a = get(p++); val b = get(p++); bsExtra = (a shl 8) or b; bsExtra + 1 }
            else -> 256 shl (bsCode - 8)
        }
        val sr = when (srCode) {
            0 -> siRate
            in 1..11 -> SR_TABLE[srCode]
            12 -> { srExtra = get(p++); srExtra * 1000 }
            13 -> { val a = get(p++); val b = get(p++); srExtra = (a shl 8) or b; srExtra }
            14 -> { val a = get(p++); val b = get(p++); srExtra = (a shl 8) or b; srExtra * 10 }
            else -> return null
        }
        val bps = if (ssCode == 0) siBps else SS_TABLE[ssCode]
        val hb = ByteArray(p + 1); for (i in 0..p) { val v = get(i); if (v < 0) return null; hb[i] = v.toByte() }
        if (crc8(hb, 0, p) != (hb[p].toInt() and 0xFF)) return null
        return Header(variable, bs, sr, chanCode, bps, n, p + 1, bsCode, srCode, ssCode, bsExtra, srExtra)
    }

    // ------------------------------------------------------------------ indexing
    fun index(f: File): Index {
        Reader(f).use { r ->
            if (r.at(0) != 'f'.code || r.at(1) != 'L'.code || r.at(2) != 'a'.code || r.at(3) != 'C'.code) {
                // skip a leading ID3v2 tag, which some rippers add
                if (r.at(0) == 'I'.code && r.at(1) == 'D'.code && r.at(2) == '3'.code) {
                    val sz = (r.at(6) shl 21) or (r.at(7) shl 14) or (r.at(8) shl 7) or r.at(9)
                    return indexAt(f, r, 10L + sz + (if (r.at(5) and 0x10 != 0) 10 else 0))
                }
                throw IllegalArgumentException("Not a FLAC file")
            }
            return indexAt(f, r, 0)
        }
    }

    private fun indexAt(f: File, r: Reader, base: Long): Index {
        if (r.at(base) != 'f'.code || r.at(base + 3) != 'C'.code) throw IllegalArgumentException("Not a FLAC file")
        var p = base + 4
        var si: ByteArray? = null
        val blocks = ArrayList<Pair<Int, ByteArray>>()
        while (true) {
            val h = r.at(p); if (h < 0) throw IllegalArgumentException("Truncated FLAC header")
            val type = h and 0x7F
            val len = (r.at(p + 1) shl 16) or (r.at(p + 2) shl 8) or r.at(p + 3)
            val body = r.read(p + 4, len)
            if (type == 0) si = body else if (type != 1 && type != 127) blocks.add(Pair(type, body))
            p += 4 + len
            if (h and 0x80 != 0) break
        }
        val s = si ?: throw IllegalArgumentException("FLAC file has no STREAMINFO")
        val minBlock = ((s[0].toInt() and 0xFF) shl 8) or (s[1].toInt() and 0xFF)
        val maxBlock = ((s[2].toInt() and 0xFF) shl 8) or (s[3].toInt() and 0xFF)
        val sr = ((s[10].toInt() and 0xFF) shl 12) or ((s[11].toInt() and 0xFF) shl 4) or ((s[12].toInt() and 0xFF) ushr 4)
        val ch = ((s[12].toInt() ushr 1) and 7) + 1
        val bps = (((s[12].toInt() and 1) shl 4) or ((s[13].toInt() and 0xFF) ushr 4)) + 1
        var total = (s[13].toLong() and 0x0F)
        for (i in 14..17) total = (total shl 8) or (s[i].toLong() and 0xFF)

        val minFrame = ((s[4].toInt() and 0xFF) shl 16) or ((s[5].toInt() and 0xFF) shl 8) or (s[6].toInt() and 0xFF)
        val offs = LongArrayList(); val firsts = LongArrayList()
        var pos = p
        var expect = 0L
        var nominal = 0
        val end = r.len
        while (pos < end) {
            val h = parseHeader({ r.at(pos + it) }, null, sr, bps)
            val first = h?.let { if (it.variable) it.number else it.number * (if (nominal > 0) nominal else it.blockSize) }
            if (h == null || (offs.size > 0 && first != expect)) {
                if (offs.size == 0) { pos++; continue } // junk before first frame
                // resync: search forward for the next header that continues the stream
                var q = pos + 1; var found = false
                while (q < end) {
                    if (r.at(q) == 0xFF && (r.at(q + 1) and 0xFE) == 0xF8) {
                        val hh = parseHeader({ r.at(q + it) }, null, sr, bps)
                        if (hh != null) {
                            val ff = if (hh.variable) hh.number else hh.number * nominal
                            if (ff == expect) { pos = q; found = true; break }
                        }
                    }
                    q++
                }
                if (!found) break
                continue
            }
            if (offs.size == 0 && !h.variable) nominal = h.blockSize
            offs.add(pos); firsts.add(first!!)
            expect = first + h.blockSize
            // jump ahead past the header and keep scanning for the next sync
            var q = pos + max(h.length + 1, minFrame)
            var next = -1L
            while (q < end - 1) {
                if (r.at(q) == 0xFF && (r.at(q + 1) and 0xFE) == 0xF8) {
                    val hh = parseHeader({ r.at(q + it) }, null, sr, bps)
                    if (hh != null) {
                        val ff = if (hh.variable) hh.number else hh.number * nominal
                        if (ff == expect) { next = q; break }
                    }
                }
                q++
            }
            if (next < 0) { pos = end; break }
            pos = next
        }
        // trailing ID3v1 / APE junk is ignored by the decoder's CRC check; audio ends at file end
        offs.add(end); firsts.add(expect)
        val samples = if (total > 0) min(total, expect) else expect
        return Index(f, f.length(), f.lastModified(), sr, ch, bps, samples, minBlock, maxBlock, s, blocks,
            offs.size - 1, offs.toArray(), firsts.toArray())
    }

    private class LongArrayList { var a = LongArray(1024); var size = 0
        fun add(v: Long) { if (size == a.size) a = a.copyOf(size * 2); a[size++] = v }
        fun toArray() = a.copyOf(size) }

    // ------------------------------------------------------------------ bit reader / decoder
    private class BitReader(val b: ByteArray, var pos: Int) {
        var bit = 0 // bits consumed in current byte
        fun bits(n: Int): Int { // n <= 32, unsigned result in Int (n<32)
            var v = 0L; var k = n
            while (k > 0) {
                val cur = b[pos].toInt() and 0xFF
                val avail = 8 - bit
                val take = min(avail, k)
                val shift = avail - take
                v = (v shl take) or ((cur ushr shift) and ((1 shl take) - 1)).toLong()
                bit += take; k -= take
                if (bit == 8) { bit = 0; pos++ }
            }
            return v.toInt()
        }
        fun signed(n: Int): Int { if (n == 0) return 0; val v = bits(n); return (v shl (32 - n)) shr (32 - n) }
        fun unary(): Int { var n = 0; while (bits(1) == 0) n++; return n }
        fun rice(k: Int): Int { val q = unary(); val u = if (k > 0) (q shl k) or bits(k) else q; return (u ushr 1) xor -(u and 1) }
        fun align() { if (bit != 0) { bit = 0; pos++ } }
    }

    /** Decode the frame starting at [off] in [b]. Returns channel arrays and the frame length in bytes. */
    fun decodeFrame(b: ByteArray, off: Int, ix: Index): Pair<Array<IntArray>, Int> {
        val h = parseHeader({ if (off + it < b.size) b[off + it].toInt() and 0xFF else -1 }, ix, ix.sampleRate, ix.bps)
            ?: throw IllegalStateException("Bad FLAC frame header")
        val br = BitReader(b, off + h.length)
        val n = h.blockSize
        val out = Array(h.channels) { IntArray(n) }
        for (c in 0 until h.channels) {
            val side = (h.chanCode == 8 && c == 1) || (h.chanCode == 9 && c == 0) || (h.chanCode == 10 && c == 1)
            decodeSubframe(br, out[c], n, h.bps + if (side) 1 else 0)
        }
        when (h.chanCode) {
            8 -> for (i in 0 until n) out[1][i] = out[0][i] - out[1][i]
            9 -> for (i in 0 until n) out[0][i] += out[1][i]
            10 -> for (i in 0 until n) { var m = out[0][i]; val s = out[1][i]; m = (m shl 1) or (s and 1); out[0][i] = (m + s) shr 1; out[1][i] = (m - s) shr 1 }
        }
        br.align()
        val crcPos = br.pos
        val crc = ((b[crcPos].toInt() and 0xFF) shl 8) or (b[crcPos + 1].toInt() and 0xFF)
        if (crc16(b, off, crcPos - off) != crc) throw IllegalStateException("FLAC frame CRC mismatch")
        return Pair(out, crcPos + 2 - off)
    }

    private fun decodeSubframe(br: BitReader, x: IntArray, n: Int, bps0: Int) {
        if (br.bits(1) != 0) throw IllegalStateException("Bad subframe")
        val type = br.bits(6)
        var wasted = 0
        if (br.bits(1) == 1) wasted = br.unary() + 1
        val bps = bps0 - wasted
        when {
            type == 0 -> { val v = br.signed(bps); x.fill(v) }
            type == 1 -> for (i in 0 until n) x[i] = br.signed(bps)
            type in 8..12 -> {
                val order = type and 7
                for (i in 0 until order) x[i] = br.signed(bps)
                residual(br, x, n, order)
                for (i in order until n) x[i] += when (order) {
                    0 -> 0
                    1 -> x[i - 1]
                    2 -> 2 * x[i - 1] - x[i - 2]
                    3 -> 3 * x[i - 1] - 3 * x[i - 2] + x[i - 3]
                    else -> 4 * x[i - 1] - 6 * x[i - 2] + 4 * x[i - 3] - x[i - 4]
                }
            }
            type >= 32 -> {
                val order = (type and 31) + 1
                for (i in 0 until order) x[i] = br.signed(bps)
                val prec = br.bits(4) + 1
                val shift = br.signed(5)
                val q = IntArray(order) { br.signed(prec) }
                residual(br, x, n, order)
                for (i in order until n) {
                    var s = 0L
                    for (j in 0 until order) s += q[j].toLong() * x[i - j - 1]
                    x[i] += (s shr shift).toInt()
                }
            }
            else -> throw IllegalStateException("Reserved subframe type")
        }
        if (wasted > 0) for (i in 0 until n) x[i] = x[i] shl wasted
    }

    private fun residual(br: BitReader, x: IntArray, n: Int, order: Int) {
        val method = br.bits(2)
        val pbits = if (method == 0) 4 else 5
        val esc = (1 shl pbits) - 1
        val po = br.bits(4)
        val parts = 1 shl po
        var i = order
        for (p in 0 until parts) {
            val cnt = (n shr po) - if (p == 0) order else 0
            val k = br.bits(pbits)
            if (k == esc) { val nb = br.bits(5); repeat(cnt) { x[i++] = br.signed(nb) } }
            else repeat(cnt) { x[i++] = br.rice(k) }
        }
    }

    // ------------------------------------------------------------------ bit writer / encoder
    private class BitWriter(cap: Int) {
        var b = ByteArray(cap); var pos = 0; var acc = 0L; var nb = 0
        fun bits(v: Long, n: Int) {
            if (n == 0) return
            var k = n
            while (k > 0) {
                val take = min(k, 32)
                k -= take
                acc = (acc shl take) or ((v ushr k) and ((1L shl take) - 1)); nb += take
                while (nb >= 8) { nb -= 8; put(((acc ushr nb) and 0xFF).toInt()) }
            }
        }
        fun bits(v: Int, n: Int) = bits(v.toLong(), n)
        fun signed(v: Int, n: Int) = bits(v.toLong() and ((1L shl n) - 1), n)
        fun rice(v: Int, k: Int) {
            val u = ((v shl 1) xor (v shr 31)).toLong() and 0xFFFFFFFFL
            var q = u ushr k
            while (q >= 32) { bits(0, 32); q -= 32 }
            bits(1L, q.toInt() + 1)
            if (k > 0) bits(u and ((1L shl k) - 1), k)
        }
        fun align() { if (nb > 0) bits(0, 8 - nb) }
        fun put(v: Int) { if (pos == b.size) b = b.copyOf(b.size * 2); b[pos++] = v.toByte() }
        fun bytes() = b.copyOf(pos)
    }

    private fun writeCoded(w: BitWriter, n: Long) {
        when {
            n < 0x80 -> w.bits(n.toInt(), 8)
            n < 0x800 -> { w.bits(0xC0 or (n ushr 6).toInt(), 8); w.bits(0x80 or (n and 0x3F).toInt(), 8) }
            else -> {
                var more = when { n < 0x10000 -> 2; n < 0x200000 -> 3; n < 0x4000000 -> 4; n < 0x80000000L -> 5; else -> 6 }
                val lead = when (more) { 2 -> 0xE0; 3 -> 0xF0; 4 -> 0xF8; 5 -> 0xFC; else -> 0xFE }
                w.bits(lead or (n ushr (6 * more)).toInt(), 8)
                while (more > 0) { more--; w.bits(0x80 or ((n ushr (6 * more)) and 0x3F).toInt(), 8) }
            }
        }
    }

    private fun bsCodeFor(n: Int): Pair<Int, Int> = when (n) {
        192 -> Pair(1, -1); 576 -> Pair(2, -1); 1152 -> Pair(3, -1); 2304 -> Pair(4, -1); 4608 -> Pair(5, -1)
        256 -> Pair(8, -1); 512 -> Pair(9, -1); 1024 -> Pair(10, -1); 2048 -> Pair(11, -1); 4096 -> Pair(12, -1)
        8192 -> Pair(13, -1); 16384 -> Pair(14, -1); 32768 -> Pair(15, -1)
        else -> if (n <= 256) Pair(6, n - 1) else Pair(7, n - 1)
    }

    private fun srCode(sr: Int): Int = SR_TABLE.indexOf(sr).let { if (it > 0) it else 0 }
    private fun ssCode(bps: Int): Int = SS_TABLE.indexOf(bps).let { if (it > 0) it else 0 }

    /** Header bytes (sync..CRC-8) for a frame of [n] samples starting at output sample [first]. */
    private fun header(n: Int, first: Long, chanCode: Int, ix: Index): ByteArray {
        val w = BitWriter(16)
        val (bc, bx) = bsCodeFor(n)
        w.bits(0xFFF9, 16)
        w.bits(bc, 4); w.bits(srCode(ix.sampleRate), 4)
        w.bits(chanCode, 4); w.bits(ssCode(ix.bps), 3); w.bits(0, 1)
        writeCoded(w, first)
        if (bc == 6) w.bits(bx, 8) else if (bc == 7) w.bits(bx, 16)
        val b = w.bytes()
        val out = b.copyOf(b.size + 1); out[b.size] = crc8(b, 0, b.size).toByte()
        return out
    }

    /** Copy of an existing frame with its header renumbered to output sample [first]. */
    fun renumber(frame: ByteArray, first: Long, ix: Index): ByteArray {
        val h = parseHeader({ if (it < frame.size) frame[it].toInt() and 0xFF else -1 }, ix, ix.sampleRate, ix.bps)!!
        val w = BitWriter(16)
        w.bits(0xFFF9, 16)
        w.bits(frame[2].toInt() and 0xFF, 8); w.bits(frame[3].toInt() and 0xFF, 8)
        writeCoded(w, first)
        if (h.bsCode == 6) w.bits(h.bsExtra, 8) else if (h.bsCode == 7) w.bits(h.bsExtra, 16)
        if (h.srCode == 12) w.bits(h.srExtra, 8) else if (h.srCode == 13 || h.srCode == 14) w.bits(h.srExtra, 16)
        val hb = w.bytes()
        val bodyLen = frame.size - h.length - 2
        val out = ByteArray(hb.size + 1 + bodyLen + 2)
        System.arraycopy(hb, 0, out, 0, hb.size)
        out[hb.size] = crc8(hb, 0, hb.size).toByte()
        System.arraycopy(frame, h.length, out, hb.size + 1, bodyLen)
        val c = crc16(out, 0, out.size - 2)
        out[out.size - 2] = (c ushr 8).toByte(); out[out.size - 1] = c.toByte()
        return out
    }

    /** Encode one frame. */
    fun encodeFrame(ch: Array<IntArray>, n: Int, first: Long, ix: Index): ByteArray {
        val bps = ix.bps
        var chanCode = ch.size - 1
        var sig: Array<IntArray> = ch
        var sbps = IntArray(ch.size) { bps }
        if (ch.size == 2 && n > 4) {
            val l = ch[0]; val r = ch[1]
            val m = IntArray(n) { (l[it] + r[it]) shr 1 }; val s = IntArray(n) { l[it] - r[it] }
            val cl = cost(l, n); val cr = cost(r, n); val cm = cost(m, n); val cs = cost(s, n)
            val opts = listOf(cl + cr to 1, cl + cs to 8, cr + cs to 9, cm + cs to 10)
            when (opts.minByOrNull { it.first }!!.second) {
                8 -> { chanCode = 8; sig = arrayOf(l, s); sbps = intArrayOf(bps, bps + 1) }
                9 -> { chanCode = 9; sig = arrayOf(s, r); sbps = intArrayOf(bps + 1, bps) }
                10 -> { chanCode = 10; sig = arrayOf(m, s); sbps = intArrayOf(bps, bps + 1) }
            }
        }
        val w = BitWriter(n * ch.size * (bps + 1) / 8 + 64)
        val hb = header(n, first, chanCode, ix)
        for (v in hb) w.bits(v.toInt() and 0xFF, 8)
        for (c in sig.indices) encodeSubframe(w, sig[c], n, sbps[c])
        w.align()
        val body = w.bytes()
        val c16 = crc16(body, 0, body.size)
        val out = body.copyOf(body.size + 2)
        out[body.size] = (c16 ushr 8).toByte(); out[body.size + 1] = c16.toByte()
        return out
    }

    private fun cost(x: IntArray, n: Int): Long { var s = 0L; for (i in 2 until n) s += abs(x[i].toLong() - 2L * x[i - 1] + x[i - 2]); return s }

    private class Choice(val kind: Int, val order: Int, val bits: Long, val res: IntArray?, val qlp: IntArray? = null, val prec: Int = 0, val shift: Int = 0, val po: Int = 0, val ks: IntArray? = null)

    private fun encodeSubframe(w: BitWriter, x0: IntArray, n: Int, bps0: Int) {
        // wasted bits
        var or = 0; for (i in 0 until n) or = or or x0[i]
        var x = x0; var bps = bps0; var wasted = 0
        if (or == 0) { w.bits(0, 1); w.bits(0, 6); w.bits(0, 1); w.signed(0, bps); return }
        while (or and 1 == 0) { or = or ushr 1; wasted++ }
        if (wasted > 0) { x = IntArray(n) { x0[it] shr wasted }; bps -= wasted }
        val allSame = (1 until n).all { x[it] == x[0] }
        fun hdr(type: Int) { w.bits(0, 1); w.bits(type, 6); if (wasted > 0) { w.bits(1, 1); w.bits(1L, wasted) } else w.bits(0, 1) }
        if (allSame) { hdr(0); w.signed(x[0], bps); return }
        val rice2 = bps > 16
        var best = Choice(1, 0, n.toLong() * bps, null)
        // fixed predictors
        for (order in 1..min(3, n - 1)) {
            val res = IntArray(n - order)
            var ok = true
            for (i in order until n) {
                val p: Long = when (order) {
                    0 -> 0L
                    1 -> x[i - 1].toLong()
                    2 -> 2L * x[i - 1] - x[i - 2]
                    3 -> 3L * x[i - 1] - 3L * x[i - 2] + x[i - 3]
                    else -> 4L * x[i - 1] - 6L * x[i - 2] + 4L * x[i - 3] - x[i - 4]
                }
                val r = x[i] - p
                if (r > Int.MAX_VALUE / 2 || r < Int.MIN_VALUE / 2) { ok = false; break }
                res[i - order] = r.toInt()
            }
            if (!ok) continue
            val (bits, po, ks) = riceCost(res, n, order, rice2)
            val total = bits + order.toLong() * bps
            if (total < best.bits) best = Choice(2, order, total, res, po = po, ks = ks)
        }
        // LPC
        if (n > 32) {
            val maxOrder = min(12, n / 4)
            val lp = lpc(x, n, maxOrder)
            for (order in intArrayOf(2, 4, 6, 8, 12)) {
                if (order > maxOrder) continue
                val coef = lp[order - 1] ?: continue
                val prec = if (bps <= 16) min(14, 12 + (if (n > 2048) 1 else 0)) else 15
                val q = quantize(coef, prec) ?: continue
                val (qlp, shift) = q
                val res = IntArray(n - order)
                var ok = true
                for (i in order until n) {
                    var s = 0L
                    for (j in 0 until order) s += qlp[j].toLong() * x[i - j - 1]
                    val r = x[i] - (s shr shift)
                    if (r > Int.MAX_VALUE / 2 || r < Int.MIN_VALUE / 2) { ok = false; break }
                    res[i - order] = r.toInt()
                }
                if (!ok) continue
                val (bits, po, ks) = riceCost(res, n, order, rice2)
                val total = bits + order.toLong() * bps + 4 + 5 + order.toLong() * prec
                if (total < best.bits) best = Choice(3, order, total, res, qlp, prec, shift, po, ks)
            }
        }
        when (best.kind) {
            1 -> { hdr(1); for (i in 0 until n) w.signed(x[i], bps) }
            2 -> { hdr(8 + best.order); for (i in 0 until best.order) w.signed(x[i], bps); writeResidual(w, best, n, rice2) }
            else -> {
                hdr(32 + best.order - 1)
                for (i in 0 until best.order) w.signed(x[i], bps)
                w.bits(best.prec - 1, 4); w.signed(best.shift, 5)
                for (c in best.qlp!!) w.signed(c, best.prec)
                writeResidual(w, best, n, rice2)
            }
        }
    }

    private fun writeResidual(w: BitWriter, c: Choice, n: Int, rice2: Boolean) {
        w.bits(if (rice2) 1 else 0, 2)
        w.bits(c.po, 4)
        val parts = 1 shl c.po
        var i = 0
        for (p in 0 until parts) {
            val cnt = (n shr c.po) - if (p == 0) c.order else 0
            val k = c.ks!![p]
            w.bits(k, if (rice2) 5 else 4)
            repeat(cnt) { w.rice(c.res!![i++], k) }
        }
    }

    /** Best partition order and Rice parameters; returns (bits, order, params). */
    private fun riceCost(res: IntArray, n: Int, order: Int, rice2: Boolean): Triple<Long, Int, IntArray> {
        val kmax = if (rice2) 30 else 14
        var maxPo = 0
        while (maxPo < 8 && n % (2 shl maxPo) == 0 && (n shr (maxPo + 1)) > order) maxPo++
        // sums per finest partition
        val fine = 1 shl maxPo
        val sums = LongArray(fine); val cnts = IntArray(fine)
        var i = 0
        for (p in 0 until fine) {
            val cnt = (n shr maxPo) - if (p == 0) order else 0
            var s = 0L
            repeat(cnt) { val v = res[i++]; s += ((v.toLong() shl 1) xor (v.toLong() shr 63)) }
            sums[p] = s; cnts[p] = cnt
        }
        var bestBits = Long.MAX_VALUE; var bestPo = 0; var bestK = IntArray(1)
        for (po in maxPo downTo 0) {
            val parts = 1 shl po; val group = fine / parts
            val ks = IntArray(parts); var bits = 6L
            for (p in 0 until parts) {
                var s = 0L; var c = 0
                for (g in 0 until group) { s += sums[p * group + g]; c += cnts[p * group + g] }
                var bk = 0; var bb = Long.MAX_VALUE
                if (c == 0) { bk = 0; bb = 0 } else {
                    val est = if (s > c) floor(ln(s.toDouble() / c) / ln(2.0)).toInt() else 0
                    for (k in max(0, est - 1)..min(kmax, est + 1)) {
                        val b = c.toLong() * (k + 1) + (s ushr k)
                        if (b < bb) { bb = b; bk = k }
                    }
                }
                ks[p] = bk; bits += bb + (if (rice2) 5 else 4)
            }
            if (bits < bestBits) { bestBits = bits; bestPo = po; bestK = ks }
        }
        return Triple(bestBits, bestPo, bestK)
    }

    /** LPC coefficient sets for orders 1..maxOrder (Welch-windowed autocorrelation + Levinson–Durbin). */
    private fun lpc(x: IntArray, n: Int, maxOrder: Int): Array<DoubleArray?> {
        val wx = DoubleArray(n)
        val half = (n - 1) / 2.0
        for (i in 0 until n) { val t = (i - half) / (half + 1); wx[i] = x[i] * (1 - t * t) }
        val ac = DoubleArray(maxOrder + 1)
        for (lag in 0..maxOrder) { var s = 0.0; for (i in lag until n) s += wx[i] * wx[i - lag]; ac[lag] = s }
        val out = arrayOfNulls<DoubleArray>(maxOrder)
        if (ac[0] == 0.0) return out
        ac[0] *= 1.0 + 1e-9
        var err = ac[0]
        var a = DoubleArray(maxOrder + 1); a[0] = 1.0
        for (i in 1..maxOrder) {
            var acc = ac[i]
            for (j in 1 until i) acc += a[j] * ac[i - j]
            val k = -acc / err
            val na = a.copyOf()
            for (j in 1 until i) na[j] = a[j] + k * a[i - j]
            na[i] = k
            a = na
            err *= (1 - k * k)
            out[i - 1] = DoubleArray(i) { -a[it + 1] }
            if (err <= 0) break
        }
        return out
    }

    private fun quantize(c: DoubleArray, precision: Int): Pair<IntArray, Int>? {
        var cmax = 0.0; for (v in c) cmax = max(cmax, abs(v))
        if (cmax <= 0.0 || cmax.isNaN()) return null
        val p = precision - 1
        val qmax = (1 shl p) - 1; val qmin = -(1 shl p)
        val log2c = Math.getExponent(cmax) + 1 // cmax = m * 2^log2c, 0.5 <= m < 1
        var shift = p - log2c
        if (shift > 15) shift = 15
        if (shift < 0) return null
        val q = IntArray(c.size)
        var e = 0.0
        for (i in c.indices) {
            e += c[i] * (1 shl shift)
            var v = Math.round(e).toInt()
            if (v > qmax) v = qmax; if (v < qmin) v = qmin
            e -= v; q[i] = v
        }
        return Pair(q, shift)
    }

    // ------------------------------------------------------------------ Vorbis comments
    fun parseComments(b: ByteArray): Pair<String, List<String>> {
        var p = 0
        fun u32(): Int { val v = (b[p].toInt() and 0xFF) or ((b[p + 1].toInt() and 0xFF) shl 8) or ((b[p + 2].toInt() and 0xFF) shl 16) or ((b[p + 3].toInt() and 0xFF) shl 24); p += 4; return v }
        return try {
            val vl = u32(); val vendor = String(b, p, vl, Charsets.UTF_8); p += vl
            val n = u32()
            val list = ArrayList<String>()
            repeat(n) { val l = u32(); list.add(String(b, p, l, Charsets.UTF_8)); p += l }
            Pair(vendor, list)
        } catch (e: Exception) { Pair("", emptyList()) }
    }

    private fun buildComments(vendor: String, list: List<String>): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        fun u32(v: Int) { out.write(v and 0xFF); out.write((v ushr 8) and 0xFF); out.write((v ushr 16) and 0xFF); out.write((v ushr 24) and 0xFF) }
        val vb = vendor.toByteArray(Charsets.UTF_8); u32(vb.size); out.write(vb)
        u32(list.size)
        for (s in list) { val sb = s.toByteArray(Charsets.UTF_8); u32(sb.size); out.write(sb) }
        return out.toByteArray()
    }

    // ------------------------------------------------------------------ export
    fun export(ix: Index, seg: Segment, progress: ((Double) -> Unit)? = null): Result {
        val start = seg.start.coerceIn(0, ix.samples)
        val end = seg.end.coerceIn(start + 1, ix.samples)
        val total = end - start
        val gain = 10.0.pow(seg.gainDb / 20.0)
        val changeAll = abs(seg.gainDb) > 1e-9
        val dither = changeAll || seg.fadeIn > 0 || seg.fadeOut > 0
        val fIn = seg.fadeIn.coerceIn(0, total); val fOut = seg.fadeOut.coerceIn(0, total)
        // frames overlapping [start, end)
        var f0 = lowerFrame(ix, start)
        var f1 = lowerFrame(ix, end - 1) + 1
        f0 = f0.coerceIn(0, ix.count - 1); f1 = f1.coerceIn(f0 + 1, ix.count)

        val tmp = File(seg.out.parentFile, "." + seg.out.name + ".aetmp")
        seg.out.parentFile?.mkdirs()
        val md5 = MessageDigest.getInstance("MD5")
        val bpsBytes = (ix.bps + 7) / 8
        var minB = Int.MAX_VALUE; var maxB = 0; var minF = Int.MAX_VALUE; var maxF = 0
        var copied = 0; var encoded = 0
        val lim = (1 shl (ix.bps - 1))

        Reader(ix.file).use { r ->
            RandomAccessFile(tmp, "rw").use { out ->
                out.setLength(0)
                // metadata
                out.write(byteArrayOf('f'.code.toByte(), 'L'.code.toByte(), 'a'.code.toByte(), 'C'.code.toByte()))
                val siPos = out.filePointer
                out.write(byteArrayOf(0, 0, 0, 34)); out.write(ByteArray(34))
                val (vendor, srcComments) = ix.comments()
                val comments = seg.comments ?: srcComments
                val metas = ArrayList<Pair<Int, ByteArray>>()
                metas.add(Pair(4, buildComments(if (vendor.isNotEmpty()) vendor else "Archive Editor", comments)))
                if (seg.keepPictures) ix.blocks.filter { it.first == 6 }.forEach { metas.add(it) }
                metas.add(Pair(1, ByteArray(8192)))
                metas.forEachIndexed { i, (t, b) ->
                    out.write((if (i == metas.size - 1) 0x80 or t else t)); out.write(b.size ushr 16); out.write(b.size ushr 8); out.write(b.size)
                    out.write(b)
                }
                // audio: plan the output units first (cheap), then decode/encode them in parallel batches
                class Unit(val frames: IntArray, val s0: Long, val s1: Long, val copy: Boolean, val outFirst: Long, val last: Boolean)
                val units = ArrayList<Unit>()
                var op = 0L
                var carry = -1 // frame index whose tiny remainder is merged into the next unit
                var carryS0 = 0L
                for (f in f0 until f1) {
                    val a = ix.first[f]; val b = ix.first[f + 1]
                    val s0 = max(start, a); val s1 = min(end, b)
                    val partial = s0 > a || s1 < b
                    val faded = (fIn > 0 && s0 < start + fIn) || (fOut > 0 && s1 > end - fOut)
                    val last = f == f1 - 1
                    if (carry >= 0) {
                        units.add(Unit(intArrayOf(carry, f), carryS0, s1, false, op, last)); op += s1 - carryS0; carry = -1; continue
                    }
                    if (op == 0L && s1 - s0 < 16 && !last) { carry = f; carryS0 = s0; continue }
                    units.add(Unit(intArrayOf(f), s0, s1, !partial && !faded && !changeAll, op, last)); op += s1 - s0
                }
                if (carry >= 0) { val s1 = min(end, ix.first[carry + 1]); units.add(Unit(intArrayOf(carry), carryS0, s1, false, op, true)); op += s1 - carryS0 }

                val threads = max(1, min(4, Runtime.getRuntime().availableProcessors() - 1))
                val pool = java.util.concurrent.Executors.newFixedThreadPool(threads)
                try {
                    var u = 0
                    while (u < units.size) {
                        val batch = units.subList(u, min(units.size, u + 48))
                        val raws = batch.map { un -> un.frames.map { f -> r.read(ix.offsets[f], (ix.offsets[f + 1] - ix.offsets[f]).toInt()) } }
                        val futures = batch.mapIndexed { bi, un ->
                            pool.submit(java.util.concurrent.Callable {
                                val dec = un.frames.mapIndexed { k, f -> Pair(f, decodeFrame(raws[bi][k], 0, ix)) }
                                if (un.copy) {
                                    val (pcm, flen) = dec[0].second
                                    Triple(renumber(raws[bi][0].copyOf(flen), un.outFirst, ix), pcm, (un.s1 - un.s0).toInt())
                                } else {
                                    val n = (un.s1 - un.s0).toInt()
                                    val chs = ix.channels
                                    val ch = Array(chs) { IntArray(n) }
                                    var w = 0
                                    for ((f, d) in dec) {
                                        val a = ix.first[f]
                                        val x0 = max(un.s0, a); val x1 = min(un.s1, ix.first[f + 1])
                                        for (c in 0 until chs) System.arraycopy(d.first[c], (x0 - a).toInt(), ch[c], w, (x1 - x0).toInt())
                                        w += (x1 - x0).toInt()
                                    }
                                    if (changeAll || fIn > 0 || fOut > 0) {
                                        val rnd = java.util.Random(un.outFirst * 31 + 7)
                                        for (i in 0 until n) {
                                            val t = un.s0 + i - start
                                            var g = gain
                                            if (fIn > 0 && t < fIn) g *= (t + 0.5) / fIn
                                            if (fOut > 0 && total - t <= fOut) g *= (total - t - 0.5) / fOut
                                            if (g == 1.0) continue
                                            for (c in 0 until chs) {
                                                var v = ch[c][i] * g
                                                if (dither && ix.bps <= 16) v += rnd.nextDouble() - rnd.nextDouble()
                                                var q = v.roundToLong()
                                                if (q >= lim) q = (lim - 1).toLong(); if (q < -lim) q = (-lim).toLong()
                                                ch[c][i] = q.toInt()
                                            }
                                        }
                                    }
                                    Triple(encodeFrame(ch, n, un.outFirst, ix), ch, n)
                                }
                            })
                        }
                        for ((bi, fu) in futures.withIndex()) {
                            val (fr, pcm, n) = fu.get()
                            val un = batch[bi]
                            out.write(fr)
                            if (un.copy) copied++ else encoded++
                            if (!un.last) { minB = min(minB, n); maxB = max(maxB, n) } else maxB = max(maxB, n)
                            minF = min(minF, fr.size); maxF = max(maxF, fr.size)
                            feedMd5(md5, pcm, n, bpsBytes)
                        }
                        u += batch.size
                        progress?.invoke(u.toDouble() / units.size)
                    }
                } finally { pool.shutdown() }
                val outPos = op
                // STREAMINFO
                val si = ByteArray(34)
                val mb = if (minB == Int.MAX_VALUE) maxB else minB
                fun put(off: Int, v: Long, n: Int) { for (i in 0 until n) si[off + i] = (v ushr (8 * (n - 1 - i))).toByte() }
                put(0, max(16, min(mb, maxB)).toLong(), 2); put(2, max(16, maxB).toLong(), 2)
                put(4, if (minF == Int.MAX_VALUE) 0 else minF.toLong(), 3); put(7, maxF.toLong(), 3)
                val packed = (ix.sampleRate.toLong() shl 44) or ((ix.channels - 1).toLong() shl 41) or ((ix.bps - 1).toLong() shl 36) or outPos
                put(10, packed, 8)
                System.arraycopy(md5.digest(), 0, si, 18, 16)
                out.seek(siPos + 4); out.write(si)
                if (outPos != total) throw IllegalStateException("Length mismatch: wrote $outPos of $total samples")
            }
        }
        if (seg.out.exists() && !seg.out.delete()) throw IllegalStateException("Could not replace ${seg.out.name}")
        if (!tmp.renameTo(seg.out)) throw IllegalStateException("Could not save ${seg.out.name}")
        return Result(seg.out, total, seg.out.length(), copied, encoded)
    }

    private fun feedMd5(md: MessageDigest, ch: Array<IntArray>, n: Int, bytes: Int) {
        val buf = ByteArray(n * ch.size * bytes)
        var p = 0
        for (i in 0 until n) for (c in ch.indices) { var v = ch[c][i]; repeat(bytes) { buf[p++] = v.toByte(); v = v shr 8 } }
        md.update(buf)
    }

    /** Index of the frame containing sample [s]. */
    fun lowerFrame(ix: Index, s: Long): Int {
        var lo = 0; var hi = ix.count - 1
        while (lo < hi) { val m = (lo + hi + 1) ushr 1; if (ix.first[m] <= s) lo = m else hi = m - 1 }
        return lo
    }
}
