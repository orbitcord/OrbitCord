// Native Windows Media Foundation hardware-accelerated H.264 + AAC MP4 compressor.
// Zero external dependencies (uses system mfplat.dll / mfreadwrite.dll on Windows 10/11).
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mferror.h>
#include <cstdint>

static int wide_from_utf8(const char* src, wchar_t* dst, int cap) {
    return MultiByteToWideChar(CP_UTF8, 0, src, -1, dst, cap);
}

extern "C" int lowcord_win_mf_compress_mp4(
    const char* input_utf8,
    const char* output_utf8,
    int target_video_bps,
    int target_audio_bps
) {
    if (!input_utf8 || !output_utf8 || target_video_bps < 80000) return -1;
    wchar_t in_w[4096], out_w[4096];
    if (!wide_from_utf8(input_utf8, in_w, 4096) || !wide_from_utf8(output_utf8, out_w, 4096)) {
        return -2;
    }

    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    bool com_init = SUCCEEDED(hr);
    if (FAILED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET))) {
        if (com_init) CoUninitialize();
        return -3;
    }

    IMFAttributes* attrs = nullptr;
    IMFSourceReader* reader = nullptr;
    IMFSinkWriter* writer = nullptr;
    IMFMediaType* in_vid = nullptr;
    IMFMediaType* out_vid = nullptr;
    IMFMediaType* dec_vid = nullptr;
    IMFMediaType* out_aud = nullptr;
    IMFMediaType* dec_aud = nullptr;
    int rc = -10;

    do {
        if (FAILED(MFCreateAttributes(&attrs, 2))) break;
        attrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
        attrs->SetUINT32(MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, TRUE);

        if (FAILED(MFCreateSourceReaderFromURL(in_w, attrs, &reader))) { rc = -4; break; }
        if (FAILED(reader->GetNativeMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &in_vid))) {
            rc = -5; break;
        }

        UINT32 w = 1280, h = 720, fps_num = 30, fps_den = 1;
        MFGetAttributeSize(in_vid, MF_MT_FRAME_SIZE, &w, &h);
        MFGetAttributeRatio(in_vid, MF_MT_FRAME_RATE, &fps_num, &fps_den);
        if (w < 2) w = 640;
        if (h < 2) h = 360;
        w &= ~1u; h &= ~1u;

        // Decode video to NV12 for hardware H.264 MFT input
        if (FAILED(MFCreateMediaType(&dec_vid))) break;
        dec_vid->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        dec_vid->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
        if (FAILED(reader->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, dec_vid))) {
            rc = -6; break;
        }

        if (FAILED(MFCreateSinkWriterFromURL(out_w, nullptr, attrs, &writer))) { rc = -7; break; }

        // Configure H.264 hardware output video stream
        if (FAILED(MFCreateMediaType(&out_vid))) break;
        out_vid->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        out_vid->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
        out_vid->SetUINT32(MF_MT_AVG_BITRATE, (UINT32)target_video_bps);
        out_vid->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        MFSetAttributeSize(out_vid, MF_MT_FRAME_SIZE, w, h);
        MFSetAttributeRatio(out_vid, MF_MT_FRAME_RATE, fps_num ? fps_num : 30, fps_den ? fps_den : 1);
        MFSetAttributeRatio(out_vid, MF_MT_PIXEL_ASPECT_RATIO, 1, 1);

        DWORD vid_stream = 0;
        if (FAILED(writer->AddStream(out_vid, &vid_stream))) { rc = -8; break; }
        if (FAILED(writer->SetInputMediaType(vid_stream, dec_vid, nullptr))) { rc = -9; break; }

        // Optional AAC audio stream
        bool has_audio = false;
        DWORD aud_stream = 0;
        if (target_audio_bps > 0 && SUCCEEDED(MFCreateMediaType(&dec_aud))) {
            dec_aud->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
            dec_aud->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
            if (SUCCEEDED(reader->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, nullptr, dec_aud))) {
                IMFMediaType* actual_pcm = nullptr;
                if (SUCCEEDED(reader->GetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, &actual_pcm))) {
                    UINT32 ch = 2, sr = 48000;
                    actual_pcm->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &ch);
                    actual_pcm->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &sr);
                    if (SUCCEEDED(MFCreateMediaType(&out_aud))) {
                        out_aud->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
                        out_aud->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_AAC);
                        out_aud->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
                        out_aud->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, ch);
                        out_aud->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, sr);
                        out_aud->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, (UINT32)(target_audio_bps / 8));
                        if (SUCCEEDED(writer->AddStream(out_aud, &aud_stream)) &&
                            SUCCEEDED(writer->SetInputMediaType(aud_stream, actual_pcm, nullptr))) {
                            has_audio = true;
                        }
                    }
                    actual_pcm->Release();
                }
            }
        }

        if (FAILED(writer->BeginWriting())) { rc = -11; break; }

        // Pump video & audio samples
        bool vid_done = false, aud_done = !has_audio;
        while (!vid_done || !aud_done) {
            if (!vid_done) {
                DWORD flags = 0; LONGLONG ts = 0; IMFSample* sample = nullptr;
                hr = reader->ReadSample((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, nullptr, &flags, &ts, &sample);
                if (FAILED(hr) || (flags & MF_SOURCE_READERF_ENDOFSTREAM)) {
                    vid_done = true;
                } else if (sample) {
                    writer->WriteSample(vid_stream, sample);
                    sample->Release();
                }
            }
            if (!aud_done) {
                DWORD flags = 0; LONGLONG ts = 0; IMFSample* sample = nullptr;
                hr = reader->ReadSample((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, 0, nullptr, &flags, &ts, &sample);
                if (FAILED(hr) || (flags & MF_SOURCE_READERF_ENDOFSTREAM)) {
                    aud_done = true;
                } else if (sample) {
                    writer->WriteSample(aud_stream, sample);
                    sample->Release();
                }
            }
        }

        rc = SUCCEEDED(writer->Finalize()) ? 0 : -12;
    } while (false);

    if (out_aud) out_aud->Release();
    if (dec_aud) dec_aud->Release();
    if (out_vid) out_vid->Release();
    if (dec_vid) dec_vid->Release();
    if (in_vid) in_vid->Release();
    if (writer) writer->Release();
    if (reader) reader->Release();
    if (attrs) attrs->Release();
    MFShutdown();
    if (com_init) CoUninitialize();
    return rc;
}
#endif
