package com.manicdolphin.tagforge

import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteOrder

/** LAME MP3 encoder (native, LAME 3.100). */
object Lame {
    init { System.loadLibrary("lamejni") }
    @JvmStatic external fun init(sampleRate: Int, channels: Int, vbrQuality: Int): Long
    @JvmStatic external fun outRate(h: Long): Int
    @JvmStatic external fun encode(h: Long, left: FloatArray, right: FloatArray?, n: Int, out: ByteArray): Int
    @JvmStatic external fun flush(h: Long, out: ByteArray): Int
    @JvmStatic external fun lameTag(h: Long, out: ByteArray): Int
    @JvmStatic external fun close(h: Long)
    @JvmStatic external fun version(): String
}

/**
 * Converts FLAC / M4A (AAC, ALAC) to VBR MP3 with LAME.
 * FLAC is decoded by our own decoder; everything else by Android's MediaCodec.
 * The ID3v2.3 tag (built by the UI) is written first; the LAME/Xing header frame follows it and is
 * filled in after encoding, so players get the exact length and gapless information.
 */
object Converter {
    @Volatile var cancelled = false

    class Result(val out: File, val bytes: Long, val seconds: Double, val sampleRate: Int)

    private class Sink(val out: RandomAccessFile, val quality: Int) {
        var h = 0L; var ch = 0; var rate = 0
        var buf = ByteArray(1 shl 16)
        var samples = 0L
        fun open(sampleRate: Int, channels: Int) {
            if (h != 0L) return
            ch = if (channels >= 2) 2 else 1
            rate = sampleRate
            h = Lame.init(sampleRate, ch, quality)
            if (h == 0L) throw IllegalStateException("The MP3 encoder does not accept $sampleRate Hz, $channels channels")
        }
        fun write(l: FloatArray, r: FloatArray?, n: Int) {
            if (n <= 0) return
            val need = (1.25 * n + 7200).toInt()
            if (buf.size < need) buf = ByteArray(need)
            val k = Lame.encode(h, l, if (ch == 2) r ?: l else null, n, buf)
            if (k < 0) throw IllegalStateException("MP3 encoder error $k")
            out.write(buf, 0, k)
            samples += n
        }
        fun finish(tagEnd: Long) {
            val k = Lame.flush(h, buf)
            if (k > 0) out.write(buf, 0, k)
            val t = ByteArray(4096)
            val n = Lame.lameTag(h, t)
            if (n > 0) { out.seek(tagEnd); out.write(t, 0, n) }
        }
        fun close() { if (h != 0L) Lame.close(h); h = 0 }
    }

    fun convert(src: File, dst: File, id3: ByteArray, quality: Int, progress: (Double) -> Unit): Result {
        cancelled = false
        dst.parentFile?.mkdirs()
        val tmp = File(dst.parentFile, "." + dst.name + ".tftmp")
        var sink: Sink? = null
        try {
            RandomAccessFile(tmp, "rw").use { out ->
                out.setLength(0)
                out.write(id3)
                val s = Sink(out, quality); sink = s
                when {
                    src.name.endsWith(".flac", true) -> decodeFlac(src, s, progress)
                    Alac.codecOf(src) == "alac" -> decodeAlac(src, s, progress)   // our own decoder: phones vary in ALAC support
                    else -> decodeMedia(src, s, progress)
                }
                if (s.h == 0L) throw IllegalStateException("No audio found")
                s.finish(id3.size.toLong())
            }
            val res = Result(dst, tmp.length(), sink!!.samples.toDouble() / sink!!.rate, sink!!.rate)
            sink?.close(); sink = null
            if (dst.exists() && !dst.delete()) throw IllegalStateException("Could not replace ${dst.name}")
            if (!tmp.renameTo(dst)) throw IllegalStateException("Could not save ${dst.name}")
            return Result(dst, dst.length(), res.seconds, res.sampleRate)
        } catch (e: Throwable) {
            sink?.close()
            tmp.delete()
            throw e
        }
    }

    // ---------------------------------------------------------------- FLAC
    private fun decodeFlac(src: File, s: Sink, progress: (Double) -> Unit) {
        val ix = FlacEngine.index(src)
        s.open(ix.sampleRate, ix.channels)
        val scale = 1f / (1L shl (ix.bps - 1)).toFloat()
        RandomAccessFile(src, "r").use { r ->
            var l = FloatArray(0); var rr = FloatArray(0)
            for (f in 0 until ix.count) {
                if (cancelled) throw InterruptedException("Stopped")
                val len = (ix.offsets[f + 1] - ix.offsets[f]).toInt()
                val raw = ByteArray(len); r.seek(ix.offsets[f]); r.readFully(raw)
                val (pcm, _) = FlacEngine.decodeFrame(raw, 0, ix)
                var n = pcm[0].size
                // trust STREAMINFO's total length for the very last frame
                val left = ix.samples - ix.first[f]
                if (left < n) n = left.toInt().coerceAtLeast(0)
                if (l.size < n) { l = FloatArray(n); rr = FloatArray(n) }
                mix(pcm, n, l, rr, scale)
                s.write(l, rr, n)
                if (f % 64 == 0) progress(f.toDouble() / ix.count)
            }
        }
    }

    private fun decodeAlac(src: File, s: Sink, progress: (Double) -> Unit) {
        Alac(src).use { d ->
            s.open(d.sampleRate, d.channels)
            val scale = 1f / (1L shl (d.bitDepth - 1)).toFloat()
            val pcm = Array(d.channels) { IntArray(d.frameLength) }
            val l = FloatArray(d.frameLength); val rr = FloatArray(d.frameLength)
            var done = 0L; var k = 0
            while (true) {
                if (cancelled) throw InterruptedException("Stopped")
                var n = d.next(pcm)
                if (n < 0) break
                // the last packet can carry padding: trust the track length
                if (d.totalSamples > 0 && done + n > d.totalSamples) n = (d.totalSamples - done).toInt().coerceAtLeast(0)
                mix(pcm, n, l, rr, scale)
                s.write(l, rr, n)
                done += n
                if (++k % 32 == 0 && d.totalSamples > 0) progress(done.toDouble() / d.totalSamples)
            }
        }
    }

    /** Channel arrays -> stereo floats; more than two channels are folded down. */
    private fun mix(pcm: Array<IntArray>, n: Int, l: FloatArray, r: FloatArray, scale: Float) {
        when (pcm.size) {
            1 -> for (i in 0 until n) { l[i] = pcm[0][i] * scale; r[i] = l[i] }
            2 -> for (i in 0 until n) { l[i] = pcm[0][i] * scale; r[i] = pcm[1][i] * scale }
            else -> foldDown(pcm.size, n, l, r) { c, i -> pcm[c][i] * scale }
        }
    }

    // FL FR FC LFE BL BR (SL SR): centre and surrounds at -3 dB, LFE dropped
    private inline fun foldDown(chs: Int, n: Int, l: FloatArray, r: FloatArray, get: (Int, Int) -> Float) {
        val k = 0.7071f
        for (i in 0 until n) {
            var a = get(0, i); var b = get(1, i)
            if (chs > 2) { val c = get(2, i) * k; a += c; b += c }
            var c2 = 4
            while (c2 + 1 < chs) { a += get(c2, i) * k; b += get(c2 + 1, i) * k; c2 += 2 }
            val norm = 1f / (1f + k + (if (chs > 4) k else 0f))
            l[i] = a * norm; r[i] = b * norm
        }
    }

    // ---------------------------------------------------------------- MediaCodec (M4A / AAC / ALAC ...)
    private fun decodeMedia(src: File, s: Sink, progress: (Double) -> Unit) {
        val ex = MediaExtractor()
        ex.setDataSource(src.absolutePath)
        var track = -1
        for (i in 0 until ex.trackCount) if ((ex.getTrackFormat(i).getString(MediaFormat.KEY_MIME) ?: "").startsWith("audio/")) { track = i; break }
        if (track < 0) { ex.release(); throw IllegalStateException("No audio track") }
        ex.selectTrack(track)
        val fmt = ex.getTrackFormat(track)
        val mime = fmt.getString(MediaFormat.KEY_MIME)!!
        val durUs = if (fmt.containsKey(MediaFormat.KEY_DURATION)) fmt.getLong(MediaFormat.KEY_DURATION) else 0L
        val codec = try { MediaCodec.createDecoderByType(mime) } catch (e: Exception) {
            ex.release()
            val cc = Alac.codecOf(src)
            throw IllegalStateException(if (cc != null && mime == "audio/unknown") "TagForge can't convert this kind of audio yet (‘$cc’)" else "This phone has no decoder for $mime")
        }
        try {
            codec.configure(fmt, null, null, 0)
            codec.start()
            val info = MediaCodec.BufferInfo()
            var inDone = false
            var rate = if (fmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE) else 44100
            var chs = if (fmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT) else 2
            var enc = AudioFormat.ENCODING_PCM_16BIT
            var l = FloatArray(0); var r = FloatArray(0)
            var lastP = 0L
            while (true) {
                if (cancelled) throw InterruptedException("Stopped")
                if (!inDone) {
                    val ii = codec.dequeueInputBuffer(10_000)
                    if (ii >= 0) {
                        val ib = codec.getInputBuffer(ii)!!
                        val n = ex.readSampleData(ib, 0)
                        if (n < 0) { codec.queueInputBuffer(ii, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); inDone = true }
                        else { codec.queueInputBuffer(ii, 0, n, ex.sampleTime, 0); ex.advance() }
                    }
                }
                val oi = codec.dequeueOutputBuffer(info, 10_000)
                if (oi == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val of = codec.outputFormat
                    if (of.containsKey(MediaFormat.KEY_SAMPLE_RATE)) rate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    if (of.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) chs = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    if (of.containsKey(MediaFormat.KEY_PCM_ENCODING)) enc = of.getInteger(MediaFormat.KEY_PCM_ENCODING)
                } else if (oi >= 0) {
                    val ob = codec.getOutputBuffer(oi)!!
                    if (info.size > 0) {
                        s.open(rate, chs)
                        ob.position(info.offset); ob.limit(info.offset + info.size)
                        val bb = ob.slice().order(ByteOrder.nativeOrder())
                        val bytesPer = when (enc) { AudioFormat.ENCODING_PCM_FLOAT -> 4; AudioFormat.ENCODING_PCM_8BIT -> 1; else -> 2 }
                        val frames = info.size / (bytesPer * chs)
                        if (l.size < frames) { l = FloatArray(frames); r = FloatArray(frames) }
                        val get: (Int, Int) -> Float = when (enc) {
                            AudioFormat.ENCODING_PCM_FLOAT -> { c, i -> bb.getFloat((i * chs + c) * 4) }
                            AudioFormat.ENCODING_PCM_8BIT -> { c, i -> ((bb.get(i * chs + c).toInt() and 0xFF) - 128) / 128f }
                            else -> { c, i -> bb.getShort((i * chs + c) * 2) / 32768f }
                        }
                        when (chs) {
                            1 -> for (i in 0 until frames) { l[i] = get(0, i); r[i] = l[i] }
                            2 -> for (i in 0 until frames) { l[i] = get(0, i); r[i] = get(1, i) }
                            else -> foldDown(chs, frames, l, r, get)
                        }
                        s.write(l, r, frames)
                        if (durUs > 0 && info.presentationTimeUs - lastP > 500_000) { lastP = info.presentationTimeUs; progress(info.presentationTimeUs.toDouble() / durUs) }
                    }
                    codec.releaseOutputBuffer(oi, false)
                    if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
                }
            }
        } finally {
            try { codec.stop() } catch (e: Exception) { }
            codec.release()
            ex.release()
        }
    }
}
