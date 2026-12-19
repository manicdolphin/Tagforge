package com.manicdolphin.tagforge

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile

/** Low-level ID3 region handling: locate, strip art for fast scanning, rewrite, back up and restore. */
object Id3Io {

    private class Region(val len: Long, val old: Int, val v1present: Boolean, val oldTag: ByteArray, val oldV1: ByteArray)

    fun ss(b: ByteArray, o: Int): Int =
        ((b[o].toInt() and 0x7f) shl 21) or ((b[o + 1].toInt() and 0x7f) shl 14) or
            ((b[o + 2].toInt() and 0x7f) shl 7) or (b[o + 3].toInt() and 0x7f)

    fun be32(b: ByteArray, o: Int): Int =
        ((b[o].toInt() and 0xff) shl 24) or ((b[o + 1].toInt() and 0xff) shl 16) or
            ((b[o + 2].toInt() and 0xff) shl 8) or (b[o + 3].toInt() and 0xff)

    fun u32(n: Int): ByteArray = byteArrayOf((n ushr 24).toByte(), (n ushr 16).toByte(), (n ushr 8).toByte(), n.toByte())

    /** Size in bytes of the ID3v2 tag at the start of the file (header + body + footer), or 0. */
    fun tagSize(raf: RandomAccessFile, len: Long): Int {
        if (len < 10) return 0
        val h = ByteArray(10)
        raf.seek(0)
        raf.readFully(h)
        if (h[0] != 'I'.code.toByte() || h[1] != 'D'.code.toByte() || h[2] != '3'.code.toByte()) return 0
        var n = 10L + ss(h, 6) + (if (h[3].toInt() == 4 && (h[5].toInt() and 0x10) != 0) 10 else 0)
        if (n > len) n = len
        return n.toInt()
    }

    fun hasV1(raf: RandomAccessFile, len: Long): Boolean {
        if (len < 128) return false
        val b = ByteArray(3)
        raf.seek(len - 128)
        raf.readFully(b)
        return b[0] == 'T'.code.toByte() && b[1] == 'A'.code.toByte() && b[2] == 'G'.code.toByte()
    }

    private fun validId(b: ByteArray, p: Int): Boolean {
        if (p + 4 > b.size) return false
        for (i in 0 until 4) {
            val c = b[p + i].toInt() and 0xff
            if (!((c in 65..90) || (c in 48..57))) return false
        }
        return true
    }

    private fun frameSize4(b: ByteArray, pos: Int, end: Int): Int {
        val s1 = ss(b, pos + 4)
        val s2 = be32(b, pos + 4)
        if (s1 == s2) return s1
        val hi = (b[pos + 4].toInt() or b[pos + 5].toInt() or b[pos + 6].toInt() or b[pos + 7].toInt()) and 0x80
        if (hi != 0) return s2
        fun ok(p: Long): Boolean =
            p == end.toLong() || (p < end && b[p.toInt()].toInt() == 0) || (p + 10 <= end && validId(b, p.toInt()))
        if (ok(pos + 10L + s1)) return s1
        if (s2 >= 0 && ok(pos + 10L + s2)) return s2
        return s1
    }

    /** Returns the tag with APIC frames removed (for fast list scanning) and the number removed, or null if not possible. */
    fun stripArt(tag: ByteArray): Pair<ByteArray, Int>? {
        if (tag.size < 10) return null
        val ver = tag[3].toInt()
        val flags = tag[5].toInt() and 0xff
        if ((ver != 3 && ver != 4) || (flags and 0x80) != 0) return null
        val end = tag.size
        var pos = 10
        if ((flags and 0x40) != 0) {
            if (end < 14) return null
            pos += if (ver == 3) 4 + be32(tag, 10) else ss(tag, 10)
        }
        if (pos < 10 || pos > end) return null
        val out = ByteArrayOutputStream(4096)
        out.write(tag, 0, pos)
        var art = 0
        while (pos + 10 <= end && tag[pos].toInt() != 0 && validId(tag, pos)) {
            val fsz = if (ver == 4) frameSize4(tag, pos, end) else be32(tag, pos + 4)
            if (fsz < 0) break
            val fend = minOf(end.toLong(), pos + 10L + fsz).toInt()
            val isApic = tag[pos] == 'A'.code.toByte() && tag[pos + 1] == 'P'.code.toByte() &&
                tag[pos + 2] == 'I'.code.toByte() && tag[pos + 3] == 'C'.code.toByte()
            if (isApic) art++ else out.write(tag, pos, fend - pos)
            pos = fend
        }
        val r = out.toByteArray()
        val n = r.size - 10
        r[5] = (flags and 0x10.inv()).toByte()
        r[6] = ((n shr 21) and 0x7f).toByte()
        r[7] = ((n shr 14) and 0x7f).toByte()
        r[8] = ((n shr 7) and 0x7f).toByte()
        r[9] = (n and 0x7f).toByte()
        return Pair(r, art)
    }

    private fun region(f: File): Region = RandomAccessFile(f, "r").use { raf ->
        val len = raf.length()
        val old = tagSize(raf, len)
        val v1 = hasV1(raf, len)
        val oldTag = ByteArray(old)
        if (old > 0) {
            raf.seek(0)
            raf.readFully(oldTag)
        }
        val oldV1 = ByteArray(if (v1) 128 else 0)
        if (v1) {
            raf.seek(len - 128)
            raf.readFully(oldV1)
        }
        Region(len, old, v1, oldTag, oldV1)
    }

    /**
     * Replace the ID3v2 tag region with [tag] and handle the ID3v1 tail per [v1mode] ("keep" | "strip" | "write").
     * Writes in place when the size matches, otherwise streams to a temp file and swaps it in.
     * When [backup] is given, the original tag + v1 are saved there first so the change can be undone.
     */
    fun writeTag(f: File, tag: ByteArray, v1mode: String, v1: ByteArray?, backup: File?): JSONObject {
        if (!f.isFile) throw IOException("File not found")
        val r = region(f)
        if (backup != null) {
            backup.parentFile?.mkdirs()
            FileOutputStream(backup).use { o ->
                o.write("TFB1".toByteArray(Charsets.US_ASCII))
                o.write(u32(r.old))
                o.write(if (r.v1present) 1 else 0)
                o.write(r.oldTag)
                o.write(r.oldV1)
            }
        }
        val newV1: ByteArray? = when (v1mode) {
            "strip" -> null
            "write" -> if (v1 != null && v1.size == 128) v1 else null
            else -> if (r.v1present) r.oldV1 else null
        }
        if (tag.size == r.old && (newV1 != null) == r.v1present) {
            RandomAccessFile(f, "rw").use { raf ->
                if (tag.isNotEmpty()) {
                    raf.seek(0)
                    raf.write(tag)
                }
                if (newV1 != null) {
                    raf.seek(r.len - 128)
                    raf.write(newV1)
                }
                raf.fd.sync()
            }
        } else {
            val tmp = File(f.parentFile, "." + f.name + ".tftmp")
            try {
                RandomAccessFile(f, "r").use { src ->
                    FileOutputStream(tmp).use { o ->
                        o.write(tag)
                        val end = r.len - (if (r.v1present) 128 else 0)
                        src.seek(r.old.toLong())
                        val buf = ByteArray(1 shl 20)
                        var left = end - r.old
                        while (left > 0) {
                            val n = src.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
                            if (n <= 0) break
                            o.write(buf, 0, n)
                            left -= n
                        }
                        if (newV1 != null) o.write(newV1)
                        o.fd.sync()
                    }
                }
                val expected = tag.size.toLong() + (r.len - r.old - (if (r.v1present) 128 else 0)) + (if (newV1 != null) 128 else 0)
                if (tmp.length() != expected) throw IOException("Write verification failed")
                if (!tmp.renameTo(f)) {
                    FileInputStream(tmp).use { i -> FileOutputStream(f).use { o -> i.copyTo(o, 1 shl 20) } }
                    tmp.delete()
                }
            } catch (e: Exception) {
                tmp.delete()
                throw e
            }
        }
        return JSONObject().put("size", f.length()).put("mtime", f.lastModified()).put("backup", backup?.absolutePath ?: "")
    }

    fun restore(f: File, backup: File): JSONObject {
        DataInputStream(FileInputStream(backup)).use { i ->
            val magic = ByteArray(4)
            i.readFully(magic)
            if (String(magic, Charsets.US_ASCII) != "TFB1") throw IOException("Bad backup file")
            val n = i.readInt()
            val hasV1 = i.read() == 1
            val tag = ByteArray(n)
            i.readFully(tag)
            val v1 = if (hasV1) ByteArray(128).also { i.readFully(it) } else null
            return writeTag(f, tag, if (hasV1) "write" else "strip", v1, null)
        }
    }
}
