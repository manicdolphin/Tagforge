package com.manicdolphin.tagforge

import java.io.File
import java.io.RandomAccessFile

/**
 * Reads tags and pictures from FLAC (Vorbis comments + PICTURE blocks) and MP4/M4A (iTunes ilst atoms).
 * Everything comes back as Vorbis-style KEY=value pairs so the UI maps one format to ID3.
 */
object SourceTags {
    class Pic(val type: Int, val mime: String, val desc: String, val data: ByteArray)
    class Tags(val pairs: List<Pair<String, String>>, val pics: List<Pic>)

    fun read(f: File): Tags = if (f.name.endsWith(".flac", true)) flac(f) else mp4(f)

    // ---------------------------------------------------------------- FLAC
    fun flac(f: File): Tags {
        val pairs = ArrayList<Pair<String, String>>()
        val pics = ArrayList<Pic>()
        RandomAccessFile(f, "r").use { r ->
            val magic = ByteArray(4); r.readFully(magic)
            var base = 0L
            if (String(magic, Charsets.ISO_8859_1) == "ID3\u0003" || String(magic, 0, 3, Charsets.ISO_8859_1) == "ID3") {
                val h = ByteArray(10); r.seek(0); r.readFully(h)
                base = 10L + ((h[6].toInt() and 0x7F) shl 21 or ((h[7].toInt() and 0x7F) shl 14) or ((h[8].toInt() and 0x7F) shl 7) or (h[9].toInt() and 0x7F))
                r.seek(base); r.readFully(magic)
            }
            if (String(magic, Charsets.ISO_8859_1) != "fLaC") throw IllegalArgumentException("Not a FLAC file")
            var p = base + 4
            while (true) {
                r.seek(p)
                val hdr = r.readInt()
                val last = hdr ushr 31 == 1
                val type = (hdr ushr 24) and 0x7F
                val len = hdr and 0xFFFFFF
                if (type == 4 || type == 6) {
                    val b = ByteArray(len); r.readFully(b)
                    if (type == 4) FlacEngine.parseComments(b).second.forEach { c ->
                        val i = c.indexOf('=')
                        if (i > 0) pairs.add(Pair(c.substring(0, i), c.substring(i + 1)))
                    } else picture(b)?.let { pics.add(it) }
                }
                p += 4 + len
                if (last || p >= r.length()) break
            }
        }
        return Tags(pairs, pics)
    }

    private fun picture(b: ByteArray): Pic? = try {
        var p = 0
        fun u32(): Int { val v = ((b[p].toInt() and 0xFF) shl 24) or ((b[p + 1].toInt() and 0xFF) shl 16) or ((b[p + 2].toInt() and 0xFF) shl 8) or (b[p + 3].toInt() and 0xFF); p += 4; return v }
        val type = u32()
        val ml = u32(); val mime = String(b, p, ml, Charsets.ISO_8859_1); p += ml
        val dl = u32(); val desc = String(b, p, dl, Charsets.UTF_8); p += dl
        p += 16 // width, height, depth, colours
        val n = u32()
        Pic(type, if (mime.isEmpty()) "image/jpeg" else mime, desc, b.copyOfRange(p, p + n))
    } catch (e: Exception) { null }

    // ---------------------------------------------------------------- MP4 / M4A
    private val ITEMS = mapOf(
        "©nam" to "TITLE", "©ART" to "ARTIST", "aART" to "ALBUMARTIST", "©alb" to "ALBUM", "©day" to "DATE",
        "©gen" to "GENRE", "©wrt" to "COMPOSER", "©cmt" to "COMMENT", "©grp" to "GROUPING", "©lyr" to "LYRICS",
        "cprt" to "COPYRIGHT", "soar" to "ARTISTSORT", "soaa" to "ALBUMARTISTSORT", "soal" to "ALBUMSORT",
        "sonm" to "TITLESORT", "©st3" to "SUBTITLE", "©con" to "CONDUCTOR", "©pub" to "LABEL", "©enc" to "ENCODEDBY",
        "desc" to "DESCRIPTION", "©mvn" to "MOVEMENTNAME"
    )

    fun mp4(f: File): Tags {
        val pairs = ArrayList<Pair<String, String>>()
        val pics = ArrayList<Pic>()
        RandomAccessFile(f, "r").use { r ->
            val moov = findTop(r, "moov") ?: return Tags(pairs, pics)
            val buf = ByteArray(moov.second.toInt()); r.seek(moov.first); r.readFully(buf)
            val udta = child(buf, 0, buf.size, "udta") ?: return Tags(pairs, pics)
            val meta = child(buf, udta.first, udta.second, "meta") ?: return Tags(pairs, pics)
            // meta is a full box (4 bytes version/flags) in iTunes files; some writers omit it
            val metaStart = if (child(buf, meta.first + 4, meta.second, "ilst") != null || child(buf, meta.first + 4, meta.second, "hdlr") != null) meta.first + 4 else meta.first
            val ilst = child(buf, metaStart, meta.second, "ilst") ?: return Tags(pairs, pics)
            var p = ilst.first
            while (p + 8 <= ilst.second) {
                val size = u32(buf, p).toInt(); if (size < 8 || p + size > ilst.second) break
                val name = String(buf, p + 4, 4, Charsets.ISO_8859_1)
                val s = p + 8; val e = p + size
                if (name == "----") {
                    var mean = ""; var nm = ""; var value: String? = null
                    var q = s
                    while (q + 8 <= e) {
                        val sz = u32(buf, q).toInt(); if (sz < 8 || q + sz > e) break
                        val t = String(buf, q + 4, 4, Charsets.ISO_8859_1)
                        when (t) {
                            "mean" -> mean = String(buf, q + 12, sz - 12, Charsets.UTF_8)
                            "name" -> nm = String(buf, q + 12, sz - 12, Charsets.UTF_8)
                            "data" -> value = String(buf, q + 16, sz - 16, Charsets.UTF_8)
                        }
                        q += sz
                    }
                    if (nm.isNotEmpty() && value != null && mean.contains("apple", true)) pairs.add(Pair(nm, value))
                } else {
                    var q = s
                    while (q + 16 <= e) {
                        val sz = u32(buf, q).toInt(); if (sz < 16 || q + sz > e) break
                        if (String(buf, q + 4, 4, Charsets.ISO_8859_1) == "data") {
                            val type = u32(buf, q + 8).toInt() and 0xFFFFFF
                            val ds = q + 16; val dl = sz - 16
                            when (name) {
                                "trkn", "disk" -> if (dl >= 6) {
                                    val n = u16(buf, ds + 2); val t = u16(buf, ds + 4)
                                    if (n > 0) pairs.add(Pair(if (name == "trkn") "TRACKNUMBER" else "DISCNUMBER", if (t > 0) "$n/$t" else "$n"))
                                }
                                "tmpo" -> if (dl >= 2) { val v = u16(buf, ds); if (v > 0) pairs.add(Pair("BPM", v.toString())) }
                                "cpil" -> if (dl >= 1 && buf[ds].toInt() != 0) pairs.add(Pair("COMPILATION", "1"))
                                "gnre" -> if (dl >= 2) { val g = u16(buf, ds) - 1; if (g in GENRES.indices) pairs.add(Pair("GENRE", GENRES[g])) }
                                "covr" -> pics.add(Pic(3, if (type == 14 || (dl > 3 && buf[ds].toInt() and 0xFF == 0x89)) "image/png" else "image/jpeg", "", buf.copyOfRange(ds, ds + dl)))
                                else -> ITEMS[name]?.let { k -> if (type == 1) pairs.add(Pair(k, String(buf, ds, dl, Charsets.UTF_8))) }
                            }
                        }
                        q += sz
                    }
                }
                p += size
            }
        }
        return Tags(pairs, pics)
    }

    private fun u32(b: ByteArray, p: Int): Long = ((b[p].toLong() and 0xFF) shl 24) or ((b[p + 1].toLong() and 0xFF) shl 16) or ((b[p + 2].toLong() and 0xFF) shl 8) or (b[p + 3].toLong() and 0xFF)
    private fun u16(b: ByteArray, p: Int): Int = ((b[p].toInt() and 0xFF) shl 8) or (b[p + 1].toInt() and 0xFF)

    /** Finds a top-level atom; returns (payload start, payload length). */
    private fun findTop(r: RandomAccessFile, name: String): Pair<Long, Long>? {
        var p = 0L
        val len = r.length()
        val h = ByteArray(16)
        while (p + 8 <= len) {
            r.seek(p); r.readFully(h, 0, 8)
            var size = u32(h, 0)
            val t = String(h, 4, 4, Charsets.ISO_8859_1)
            var hl = 8L
            if (size == 1L) { r.readFully(h, 8, 8); size = 0; for (i in 8 until 16) size = (size shl 8) or (h[i].toLong() and 0xFF); hl = 16 }
            else if (size == 0L) size = len - p
            if (size < hl) return null
            if (t == name) return Pair(p + hl, size - hl)
            p += size
        }
        return null
    }

    /** Finds a child atom between [s, e) of [b]; returns (payload start, payload end). */
    private fun child(b: ByteArray, s: Int, e: Int, name: String): Pair<Int, Int>? {
        var p = s
        while (p + 8 <= e) {
            val size = u32(b, p).toInt()
            if (size < 8 || p + size > e) return null
            if (String(b, p + 4, 4, Charsets.ISO_8859_1) == name) return Pair(p + 8, p + size)
            p += size
        }
        return null
    }

    private val GENRES = arrayOf("Blues", "Classic Rock", "Country", "Dance", "Disco", "Funk", "Grunge", "Hip-Hop", "Jazz", "Metal", "New Age", "Oldies", "Other", "Pop", "R&B", "Rap", "Reggae", "Rock", "Techno", "Industrial", "Alternative", "Ska", "Death Metal", "Pranks", "Soundtrack", "Euro-Techno", "Ambient", "Trip-Hop", "Vocal", "Jazz+Funk", "Fusion", "Trance", "Classical", "Instrumental", "Acid", "House", "Game", "Sound Clip", "Gospel", "Noise", "AlternRock", "Bass", "Soul", "Punk", "Space", "Meditative", "Instrumental Pop", "Instrumental Rock", "Ethnic", "Gothic", "Darkwave", "Techno-Industrial", "Electronic", "Pop-Folk", "Eurodance", "Dream", "Southern Rock", "Comedy", "Cult", "Gangsta", "Top 40", "Christian Rap", "Pop/Funk", "Jungle", "Native American", "Cabaret", "New Wave", "Psychadelic", "Rave", "Showtunes", "Trailer", "Lo-Fi", "Tribal", "Acid Punk", "Acid Jazz", "Polka", "Retro", "Musical", "Rock & Roll", "Hard Rock")
}
