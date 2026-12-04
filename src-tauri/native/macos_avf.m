// Native macOS AVFoundation + VideoToolbox hardware H.264/AAC video compressor.
// Runs directly on Apple's media engine with zero external ffmpeg process.
#import <AVFoundation/AVFoundation.h>
#import <CoreMedia/CoreMedia.h>
#import <Foundation/Foundation.h>

static int encode_once(
    NSString *inputPath,
    NSString *outputPath,
    int64_t videoBitrate,
    int maxEdge,
    char *errBuf,
    size_t errBufLen
) {
    @autoreleasepool {
        NSFileManager *fm = [NSFileManager defaultManager];
        [fm removeItemAtPath:outputPath error:nil];

        NSURL *inURL = [NSURL fileURLWithPath:inputPath];
        NSURL *outURL = [NSURL fileURLWithPath:outputPath];
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:inURL options:@{ AVURLAssetPreferPreciseDurationAndTimingKey: @YES }];

        NSArray<AVAssetTrack *> *videoTracks = [asset tracksWithMediaType:AVMediaTypeVideo];
        if (videoTracks.count == 0) {
            snprintf(errBuf, errBufLen, "no-video-track");
            return -1;
        }
        AVAssetTrack *videoTrack = videoTracks.firstObject;
        AVAssetTrack *audioTrack = [asset tracksWithMediaType:AVMediaTypeAudio].firstObject;

        CGSize natural = videoTrack.naturalSize;
        CGAffineTransform transform = videoTrack.preferredTransform;
        CGRect transformedRect = CGRectApplyAffineTransform(CGRectMake(0, 0, natural.width, natural.height), transform);
        double srcW = fabs(transformedRect.size.width);
        double srcH = fabs(transformedRect.size.height);
        if (srcW < 2 || srcH < 2) {
            srcW = fabs(natural.width);
            srcH = fabs(natural.height);
        }

        double scale = 1.0;
        if (srcW > maxEdge || srcH > maxEdge) {
            scale = (double)maxEdge / (srcW > srcH ? srcW : srcH);
        }
        int outW = ((int)round(srcW * scale)) & ~1;
        int outH = ((int)round(srcH * scale)) & ~1;
        if (outW < 2) outW = 2;
        if (outH < 2) outH = 2;

        NSError *error = nil;
        AVAssetReader *reader = [[AVAssetReader alloc] initWithAsset:asset error:&error];
        if (!reader || error) {
            snprintf(errBuf, errBufLen, "reader-init-failed");
            return -2;
        }

        NSDictionary *videoReadSettings = @{
            (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
        };
        AVAssetReaderTrackOutput *videoOut = [[AVAssetReaderTrackOutput alloc] initWithTrack:videoTrack outputSettings:videoReadSettings];
        videoOut.alwaysCopiesSampleData = NO;
        if (![reader canAddOutput:videoOut]) {
            snprintf(errBuf, errBufLen, "reader-video-output-failed");
            return -3;
        }
        [reader addOutput:videoOut];

        AVAssetReaderTrackOutput *audioOut = nil;
        if (audioTrack) {
            NSDictionary *audioReadSettings = @{
                AVFormatIDKey: @(kAudioFormatLinearPCM),
                AVLinearPCMBitDepthKey: @16,
                AVLinearPCMIsBigEndianKey: @NO,
                AVLinearPCMIsFloatKey: @NO,
                AVLinearPCMIsNonInterleaved: @NO,
            };
            audioOut = [[AVAssetReaderTrackOutput alloc] initWithTrack:audioTrack outputSettings:audioReadSettings];
            audioOut.alwaysCopiesSampleData = NO;
            if ([reader canAddOutput:audioOut]) {
                [reader addOutput:audioOut];
            } else {
                audioOut = nil;
            }
        }

        AVAssetWriter *writer = [[AVAssetWriter alloc] initWithURL:outURL fileType:AVFileTypeMPEG4 error:&error];
        if (!writer || error) {
            snprintf(errBuf, errBufLen, "writer-init-failed");
            return -4;
        }
        writer.shouldOptimizeForNetworkUse = YES;

        NSDictionary *compressionProps = @{
            AVVideoAverageBitRateKey: @(videoBitrate),
            AVVideoProfileLevelKey: AVVideoProfileLevelH264MainAutoLevel,
            AVVideoMaxKeyFrameIntervalKey: @60,
        };
        NSDictionary *videoWriteSettings = @{
            AVVideoCodecKey: AVVideoCodecTypeH264,
            AVVideoWidthKey: @(outW),
            AVVideoHeightKey: @(outH),
            AVVideoCompressionPropertiesKey: compressionProps,
        };
        AVAssetWriterInput *videoIn = [[AVAssetWriterInput alloc] initWithMediaType:AVMediaTypeVideo outputSettings:videoWriteSettings];
        videoIn.expectsMediaDataInRealTime = NO;
        videoIn.transform = transform;
        if (![writer canAddInput:videoIn]) {
            snprintf(errBuf, errBufLen, "writer-video-input-failed");
            return -5;
        }
        [writer addInput:videoIn];

        AVAssetWriterInput *audioIn = nil;
        if (audioOut) {
            NSDictionary *audioWriteSettings = @{
                AVFormatIDKey: @(kAudioFormatMPEG4AAC),
                AVNumberOfChannelsKey: @2,
                AVSampleRateKey: @44100,
                AVEncoderBitRateKey: @64000,
            };
            audioIn = [[AVAssetWriterInput alloc] initWithMediaType:AVMediaTypeAudio outputSettings:audioWriteSettings];
            audioIn.expectsMediaDataInRealTime = NO;
            if ([writer canAddInput:audioIn]) {
                [writer addInput:audioIn];
            } else {
                audioIn = nil;
                audioOut = nil;
            }
        }

        if (![reader startReading] || ![writer startWriting]) {
            snprintf(errBuf, errBufLen, "start-failed");
            return -6;
        }
        [writer startSessionAtSourceTime:kCMTimeZero];

        dispatch_group_t group = dispatch_group_create();
        dispatch_queue_t vQueue = dispatch_queue_create("lowcord.avf.video", DISPATCH_QUEUE_SERIAL);
        dispatch_group_enter(group);
        [videoIn requestMediaDataWhenReadyOnQueue:vQueue usingBlock:^{
            while (videoIn.isReadyForMoreMediaData) {
                CMSampleBufferRef sample = [videoOut copyNextSampleBuffer];
                if (sample) {
                    BOOL ok = [videoIn appendSampleBuffer:sample];
                    CFRelease(sample);
                    if (!ok) {
                        [reader cancelReading];
                        [videoIn markAsFinished];
                        dispatch_group_leave(group);
                        return;
                    }
                } else {
                    [videoIn markAsFinished];
                    dispatch_group_leave(group);
                    return;
                }
            }
        }];

        if (audioIn && audioOut) {
            dispatch_queue_t aQueue = dispatch_queue_create("lowcord.avf.audio", DISPATCH_QUEUE_SERIAL);
            dispatch_group_enter(group);
            [audioIn requestMediaDataWhenReadyOnQueue:aQueue usingBlock:^{
                while (audioIn.isReadyForMoreMediaData) {
                    CMSampleBufferRef sample = [audioOut copyNextSampleBuffer];
                    if (sample) {
                        BOOL ok = [audioIn appendSampleBuffer:sample];
                        CFRelease(sample);
                        if (!ok) {
                            [audioIn markAsFinished];
                            dispatch_group_leave(group);
                            return;
                        }
                    } else {
                        [audioIn markAsFinished];
                        dispatch_group_leave(group);
                        return;
                    }
                }
            }];
        }

        dispatch_group_wait(group, DISPATCH_TIME_FOREVER);

        if (reader.status == AVAssetReaderStatusFailed) {
            [writer cancelWriting];
            snprintf(errBuf, errBufLen, "reader-failed");
            return -7;
        }

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        [writer finishWritingWithCompletionHandler:^{
            dispatch_semaphore_signal(sem);
        }];
        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);

        if (writer.status != AVAssetWriterStatusCompleted) {
            snprintf(errBuf, errBufLen, "writer-failed");
            return -8;
        }
        return 0;
    }
}

int lowcord_macos_compress_mp4(
    const char *input_path,
    const char *output_path,
    uint64_t limit_bytes,
    double duration_sec,
    char *err_buf,
    size_t err_buf_len
) {
    @autoreleasepool {
        if (!input_path || !output_path || limit_bytes < 1000 || duration_sec <= 0.0) {
            snprintf(err_buf, err_buf_len, "invalid-args");
            return -1;
        }
        NSString *inStr = [NSString stringWithUTF8String:input_path];
        NSString *outStr = [NSString stringWithUTF8String:output_path];
        double budget = (double)limit_bytes * 0.88;
        int64_t bitrate = (int64_t)floor(budget * 8.0 / duration_sec - 64000.0);
        if (bitrate < 64000) bitrate = 64000;

        for (int attempt = 0; attempt < 2; attempt++) {
            int rc = encode_once(inStr, outStr, bitrate, 720, err_buf, err_buf_len);
            if (rc != 0) return rc;
            NSDictionary *attrs = [[NSFileManager defaultManager] attributesOfItemAtPath:outStr error:nil];
            uint64_t sz = [attrs fileSize];
            if (sz > 12 && sz < limit_bytes) {
                return 0;
            }
            bitrate = (int64_t)floor((double)bitrate * ((budget / (double)(sz > 0 ? sz : 1)) * 0.90));
            if (bitrate < 48000) break;
        }
        [[NSFileManager defaultManager] removeItemAtPath:outStr error:nil];
        snprintf(err_buf, err_buf_len, "too-large");
        return -9;
    }
}
