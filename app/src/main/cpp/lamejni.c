/* JNI bridge to LAME: VBR (V0..V9) encoding from 32-bit float PCM. */
#include <jni.h>
#include <stdint.h>
#include <stdlib.h>
#include "lame.h"

#define FN(name) Java_com_manicdolphin_tagforge_Lame_##name

JNIEXPORT jlong JNICALL FN(init)(JNIEnv *env, jclass cls, jint sampleRate, jint channels, jint vbrQuality) {
    lame_t g = lame_init();
    if (!g) return 0;
    lame_set_in_samplerate(g, sampleRate);
    lame_set_num_channels(g, channels);
    lame_set_VBR(g, vbr_mtrh);           /* same as lame -V n */
    lame_set_VBR_q(g, vbrQuality);
    lame_set_bWriteVbrTag(g, 1);         /* Xing/LAME header: gapless info, length, TOC */
    lame_set_write_id3tag_automatic(g, 0);
    lame_set_findReplayGain(g, 1);       /* like the lame command line (ReplayGain in the LAME tag) */
    if (lame_init_params(g) < 0) { lame_close(g); return 0; }
    return (jlong)(intptr_t)g;
}

JNIEXPORT jint JNICALL FN(outRate)(JNIEnv *env, jclass cls, jlong h) {
    return lame_get_out_samplerate((lame_t)(intptr_t)h);
}

JNIEXPORT jint JNICALL FN(encode)(JNIEnv *env, jclass cls, jlong h, jfloatArray left, jfloatArray right, jint n, jbyteArray out) {
    lame_t g = (lame_t)(intptr_t)h;
    jfloat *l = (*env)->GetFloatArrayElements(env, left, NULL);
    jfloat *r = right ? (*env)->GetFloatArrayElements(env, right, NULL) : l;
    jbyte *o = (*env)->GetByteArrayElements(env, out, NULL);
    jsize cap = (*env)->GetArrayLength(env, out);
    int k = lame_encode_buffer_ieee_float(g, l, r, n, (unsigned char *)o, cap);
    (*env)->ReleaseByteArrayElements(env, out, o, 0);
    if (right) (*env)->ReleaseFloatArrayElements(env, right, r, JNI_ABORT);
    (*env)->ReleaseFloatArrayElements(env, left, l, JNI_ABORT);
    return k;
}

JNIEXPORT jint JNICALL FN(flush)(JNIEnv *env, jclass cls, jlong h, jbyteArray out) {
    jbyte *o = (*env)->GetByteArrayElements(env, out, NULL);
    int k = lame_encode_flush((lame_t)(intptr_t)h, (unsigned char *)o, (*env)->GetArrayLength(env, out));
    (*env)->ReleaseByteArrayElements(env, out, o, 0);
    return k;
}

JNIEXPORT jint JNICALL FN(lameTag)(JNIEnv *env, jclass cls, jlong h, jbyteArray out) {
    jbyte *o = (*env)->GetByteArrayElements(env, out, NULL);
    size_t k = lame_get_lametag_frame((lame_t)(intptr_t)h, (unsigned char *)o, (*env)->GetArrayLength(env, out));
    (*env)->ReleaseByteArrayElements(env, out, o, 0);
    return (jint)k;
}

JNIEXPORT void JNICALL FN(close)(JNIEnv *env, jclass cls, jlong h) {
    lame_close((lame_t)(intptr_t)h);
}

JNIEXPORT jstring JNICALL FN(version)(JNIEnv *env, jclass cls) {
    return (*env)->NewStringUTF(env, get_lame_version());
}
