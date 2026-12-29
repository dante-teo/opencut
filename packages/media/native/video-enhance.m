#include "pixel-transfer.h"
#include "worker-input.h"
#include <string.h>
#import "video-toolbox.h"

NSString *const workerName = @"enhancement";

static const OSType RGBAHalf = kCVPixelFormatType_64RGBAHalf;

typedef NS_ENUM(int, Mode) { Fast, Video, Noise };

typedef struct {
    int width, height, clock, frameTicks, frameBudget;
    int64_t count;
    double scale, rounding, strength;
    Mode mode;
} Options;

API_AVAILABLE(macos(26.0))
static id<VTFrameProcessorConfiguration> configuration(Options options) {
    int width = options.width, height = options.height;
    NSString *effect = options.mode == Fast ? LLSR : options.mode == Video ? SR : TN;
    if (!supports(effect)) {
        NSString *name = options.mode == Fast ? @"low-latency super-resolution" :
            options.mode == Video ? @"video super-resolution" : @"temporal denoising";
        fail([NSString stringWithFormat:@"VideoToolbox %@ is unsupported on this Mac. Check opencut system inspect.", name]);
    }
    if (options.mode == Fast && ![scales(effect, width, height) containsObject:@(options.scale)])
        fail([NSString stringWithFormat:@"VideoToolbox does not support %dx%d at %.1f× in the fast preset. Run opencut system inspect --json or explicitly select the quality profile.", width, height, options.scale]);
    id<VTFrameProcessorConfiguration> config = configure(effect, width, height, options.scale);
    NSString *status = modelStatus(config);
    if ([status isEqual:@"download-required"])
        fail(@"The Apple video super-resolution model requires a download. Check model availability with opencut system inspect.");
    if ([status isEqual:@"downloading"])
        fail(@"The Apple video super-resolution model is still downloading. Retry when it is ready.");
    return config;
}

API_AVAILABLE(macos(26.0))
static CVPixelBufferPoolRef makePool(NSDictionary *attributes, int width, int height, OSType format)
    CF_RETURNS_RETAINED {
    NSMutableDictionary *resolved = [attributes mutableCopy];
    resolved[(__bridge NSString *)kCVPixelBufferPixelFormatTypeKey] = @(format);
    resolved[(__bridge NSString *)kCVPixelBufferWidthKey] = @(width);
    resolved[(__bridge NSString *)kCVPixelBufferHeightKey] = @(height);
    resolved[(__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey] = @{};
    CVPixelBufferPoolRef pool = NULL;
    OSStatus status = CVPixelBufferPoolCreate(NULL, NULL, (__bridge CFDictionaryRef)resolved, &pool);
    if (status || !pool)
        fail([NSString stringWithFormat:@"Cannot create enhancement pixel buffer pool (%d).", status]);
    return pool;
}

API_AVAILABLE(macos(26.0))
static VTFrameProcessorFrame *makeFrame(CVPixelBufferPoolRef pool, CMTime pts) {
    CVPixelBufferRef buffer = NULL;
    OSStatus status = CVPixelBufferPoolCreatePixelBuffer(NULL, pool, &buffer);
    if (status || !buffer)
        fail([NSString stringWithFormat:@"Cannot allocate VideoToolbox enhancement buffer (%d).", status]);
    VTFrameProcessorFrame *frame = [[VTFrameProcessorFrame alloc] initWithBuffer:buffer presentationTimeStamp:pts];
    CVPixelBufferRelease(buffer);
    if (!frame) fail(@"VideoToolbox rejected an enhancement frame buffer.");
    return frame;
}

@interface InputFrame : NSObject
@property(nonatomic, strong) VTFrameProcessorFrame *frame API_AVAILABLE(macos(26.0));
@property(nonatomic) BOOL cut;
@end
@implementation InputFrame
@end

API_AVAILABLE(macos(26.0))
static InputFrame *readFrame(FILE *timing, int64_t index, Options options, int64_t *origin,
                             CVPixelBufferPoolRef pool, uint8_t *scratch) {
    FrameTiming decoded;
    if (!readTiming(timing, index, &decoded, @" enhancement")) return nil;
    if (index == 0) *origin = decoded.pts;
    double expected = (double)index * options.frameTicks * 1000000 / options.clock;
    if (index >= options.count || fabs((double)decoded.pts - *origin - expected) > options.rounding)
        fail(@"AI enhancement needs a constant frame cadence. Convert variable-rate input with a frameRate recipe first.");
    InputFrame *input = [InputFrame new];
    input.cut = decoded.score >= 8;
    input.frame = makeFrame(pool, CMTimeMake(index * options.frameTicks, options.clock));
    transferPixels(stdin, input.frame.buffer, ReadPixels, scratch);
    return input;
}

API_AVAILABLE(macos(26.0))
static void enhance(Options options, const char *cutsPath) {
    id<VTFrameProcessorConfiguration> config = configuration(options);
    OSType format = options.mode == Video ? RGBAHalf : NV12;
    id formats = config.destinationPixelBufferAttributes[(__bridge NSString *)kCVPixelBufferPixelFormatTypeKey];
    if (![config.frameSupportedPixelFormats containsObject:@(format)] ||
        !([formats isEqual:@(format)] || ([formats isKindOfClass:NSArray.class] && [formats containsObject:@(format)])))
        fail([NSString stringWithFormat:@"VideoToolbox rejected the dimensions or pixel format for %dx%d at %.1f×. Check opencut system inspect.", options.width, options.height, options.scale]);

    NSInteger pastCount = options.mode == Video ? 1 : 0;
    NSInteger futureCount = 0;
    if (options.mode == Noise) {
        VTTemporalNoiseFilterConfiguration *noise = (id)config;
        pastCount = noise.previousFrameCount;
        futureCount = noise.nextFrameCount;
    }
    NSInteger buffers = pastCount + futureCount + (options.mode == Video ? 3 : 2);
    if (buffers > options.frameBudget)
        fail([NSString stringWithFormat:@"AI enhancement requires a buffer limit of at least %ld frames.", (long)buffers]);

    VTFrameProcessor *processor = [VTFrameProcessor new];
    NSError *error = nil;
    if (![processor startSessionWithConfiguration:config error:&error])
        fail([NSString stringWithFormat:@"VideoToolbox could not initialize the enhancement model: %@", error]);

    FILE *cuts = cutsPath ? fopen(cutsPath, "wx") : NULL;
    if (cutsPath && !cuts) fail(@"Cannot record super-resolution shot boundaries.");
    FILE *timing = fdopen(3, "r");
    if (!timing) fail(@"Cannot open decoded enhancement timing pipe.");
    int width = (int)(options.width * options.scale), height = (int)(options.height * options.scale);
    CVPixelBufferPoolRef inputPool = makePool(config.sourcePixelBufferAttributes, options.width, options.height, format);
    CVPixelBufferPoolRef outputPool = makePool(config.destinationPixelBufferAttributes, width, height, format);
    uint8_t *scratch = allocatePixelTransferScratch(format, width);
    NSMutableArray<InputFrame *> *queue = [NSMutableArray array];
    NSMutableArray<VTFrameProcessorFrame *> *past = [NSMutableArray array];
    VTFrameProcessorFrame *previousOutput = nil;
    int64_t index = 0, origin = 0, calls = 0;
    BOOL eof = NO, reset = YES;
    while (YES) @autoreleasepool {
        while (!eof && queue.count <= (NSUInteger)futureCount) {
            InputFrame *input = readFrame(timing, index + (int64_t)queue.count, options,
                &origin, inputPool, scratch);
            if (input) [queue addObject:input];
            else eof = YES;
        }
        if (!queue.count) break;
        InputFrame *input = queue.firstObject;
        if (input.cut) {
            if (index && cuts && fprintf(cuts, "%lld\n", (long long)index) < 0)
                fail(@"Cannot write a super-resolution shot boundary.");
            [past removeAllObjects];
            previousOutput = nil;
            reset = YES;
        }
        NSMutableArray<VTFrameProcessorFrame *> *future = [NSMutableArray array];
        for (NSUInteger i = 1; i < queue.count && !queue[i].cut; i++) [future addObject:queue[i].frame];
        VTFrameProcessorFrame *result = input.frame;
        if (options.mode != Noise || past.count || future.count) {
            result = makeFrame(outputPool, input.frame.presentationTimeStamp);
            id<VTFrameProcessorParameters> params;
            switch (options.mode) {
                case Fast:
                    params = [[VTLowLatencySuperResolutionScalerParameters alloc]
                        initWithSourceFrame:input.frame destinationFrame:result];
                    break;
                case Video:
                    params = [[VTSuperResolutionScalerParameters alloc]
                        initWithSourceFrame:input.frame previousFrame:past.lastObject previousOutputFrame:previousOutput
                        opticalFlow:nil submissionMode:reset ? VTSuperResolutionScalerParametersSubmissionModeRandom :
                        VTSuperResolutionScalerParametersSubmissionModeSequential destinationFrame:result];
                    break;
                case Noise:
                    params = [[VTTemporalNoiseFilterParameters alloc]
                        initWithSourceFrame:input.frame nextFrames:future previousFrames:past destinationFrame:result
                        filterStrength:options.strength hasDiscontinuity:reset];
                    break;
            }
            if (!params || ![processor processWithParameters:params error:&error])
                fail([NSString stringWithFormat:@"VideoToolbox enhancement failed at frame %lld: %@", (long long)index, error ?: @"invalid frame parameters"]);
            calls++;
            reset = NO;
        }
        transferPixels(stdout, result.buffer, WritePixels, scratch);
        if (pastCount) {
            [past addObject:input.frame];
            if (past.count > (NSUInteger)pastCount) [past removeObjectAtIndex:0];
        }
        if (options.mode == Video) previousOutput = result;
        [queue removeObjectAtIndex:0];
        index++;
    }
    if (index != options.count || fgetc(stdin) != EOF || ferror(stdin))
        fail(@"AI enhancement decoded a different number of frames than expected. Check source timing or convert to a constant frame rate.");
    if (!calls) fail(@"AI enhancement did not run inference on any frames. Temporal noise filtering needs at least two frames from the same shot.");
    if (fflush(stdout)) fail(@"Could not flush the enhanced video stream.");
    fclose(timing);
    if (cuts && fclose(cuts)) fail(@"Cannot flush super-resolution shot boundaries.");
    free(scratch);
    [processor endSession];
    CFRelease(inputPool);
    CFRelease(outputPool);
}

static void copyTile(CVPixelBufferRef buffer, uint8_t *frame, int width, int height,
                     int x, int y, int offsetX, int offsetY, int columns, int rows, BOOL output) {
    CVPixelBufferLockFlags flags = output ? kCVPixelBufferLock_ReadOnly : 0;
    if (CVPixelBufferLockBaseAddress(buffer, flags)) fail(@"Cannot access enhancement tile.");
    for (int plane = 0; plane < 2; plane++) {
        uint8_t *base = CVPixelBufferGetBaseAddressOfPlane(buffer, plane);
        size_t stride = CVPixelBufferGetBytesPerRowOfPlane(buffer, plane);
        uint8_t *pixels = frame + plane * width * height;
        int divisor = plane ? 2 : 1;
        for (int row = 0; row < rows / divisor; row++) {
            uint8_t *tileRow = base + (offsetY / divisor + row) * stride + offsetX;
            uint8_t *frameRow = pixels + (y / divisor + row) * width + x;
            if (output) memcpy(frameRow, tileRow, columns);
            else memcpy(tileRow, frameRow, columns);
        }
    }
    CVPixelBufferUnlockBaseAddress(buffer, flags);
}

API_AVAILABLE(macos(26.0))
static void enhanceImages(int width, int height, int count) {
    if (width % 2 || height % 2) fail(@"Image dimensions must be even.");
    int w = width, h = height;
    if (![scales(LLSR, w, h) containsObject:@2]) {
        w = MIN(width, 960);
        h = MIN(height, 540);
    }
    Options options = {.width = w, .height = h, .mode = Fast, .scale = 2};
    id<VTFrameProcessorConfiguration> config = configuration(options);
    VTFrameProcessor *processor = [VTFrameProcessor new];
    NSError *error = nil;
    if (![processor startSessionWithConfiguration:config error:&error])
        fail([NSString stringWithFormat:@"Cannot start image super-resolution: %@", error]);
    CVPixelBufferPoolRef source = makePool(config.sourcePixelBufferAttributes, w, h, NV12);
    CVPixelBufferPoolRef destination = makePool(config.destinationPixelBufferAttributes, w * 2, h * 2, NV12);
    size_t bytes = width * height * 3 / 2;
    uint8_t *input = malloc(bytes), *output = malloc(bytes * 4);
    if (!input || !output) fail(@"Cannot allocate image buffers.");
    const int margin = 32;
    int stepX = w == width ? w : w - margin * 2;
    int stepY = h == height ? h : h - margin * 2;
    int index = 0;
    for (int frame = 0; frame < count; frame++) {
        if (fread(input, 1, bytes, stdin) != bytes) fail(@"Incomplete input image.");
        for (int y = 0; y < height; y += stepY) {
            int top = MIN(MAX(0, y - margin), height - h);
            for (int x = 0; x < width; x += stepX) @autoreleasepool {
                int left = MIN(MAX(0, x - margin), width - w);
                CMTime pts = CMTimeMake(index++, 25);
                VTFrameProcessorFrame *src = makeFrame(source, pts);
                VTFrameProcessorFrame *dst = makeFrame(destination, pts);
                copyTile(src.buffer, input, width, height, left, top, 0, 0, w, h, NO);
                id params = [[VTLowLatencySuperResolutionScalerParameters alloc]
                    initWithSourceFrame:src destinationFrame:dst];
                if (!params || ![processor processWithParameters:params error:&error])
                    fail([NSString stringWithFormat:@"Cannot enhance image %d at %d,%d: %@", frame, x, y, error]);
                copyTile(dst.buffer, output, width * 2, height * 2, x * 2, y * 2,
                         (x - left) * 2, (y - top) * 2, MIN(stepX, width - x) * 2, MIN(stepY, height - y) * 2, YES);
            }
        }
        if (fwrite(output, 1, bytes * 4, stdout) != bytes * 4) fail(@"Cannot write enhanced image.");
    }
    if (fgetc(stdin) != EOF || ferror(stdin) || fflush(stdout)) fail(@"Unexpected image stream length.");
    free(input);
    free(output);
    [processor endSession];
    CFRelease(source);
    CFRelease(destination);
}

int main(int argc, const char **argv) {
    if (argc == 2 && strcmp(argv[1], "--version") == 0) {
        puts(OPENCUT_VERSION);
        return 0;
    }
    @autoreleasepool {
        if (@available(macOS 26.0, *)) {
            if (argc == 5 && !strcmp(argv[1], "images")) {
                enhanceImages((int)integer(argv[2], 2, 1920), (int)integer(argv[3], 2, 1080),
                              (int)integer(argv[4], 1, 16));
                return EXIT_SUCCESS;
            }
            if (argc != 11 && argc != 12) fail(@"Invalid enhancement worker arguments.");
            Mode mode;
            if (!strcmp(argv[1], "fast")) mode = Fast;
            else if (!strcmp(argv[1], "video")) mode = Video;
            else if (!strcmp(argv[1], "noise")) mode = Noise;
            else fail(@"Unknown VideoToolbox enhancement mode.");
            Options options = {
                .width = (int)integer(argv[2], 1, 16384),
                .height = (int)integer(argv[3], 1, 16384),
                .scale = parseDecimal(argv[4], 1, 4),
                .count = integer(argv[5], 1, INT64_MAX / 1000000),
                .clock = (int)integer(argv[6], 1, 1000000),
                .frameTicks = (int)integer(argv[7], 1, 1000000),
                .rounding = parseDecimal(argv[8], 1, 2001),
                .strength = parseDecimal(argv[9], 0, 1),
                .frameBudget = (int)integer(argv[10], 1, 256),
                .mode = mode,
            };
            enhance(options, argc == 12 ? argv[11] : NULL);
        } else fail(@"VideoToolbox AI enhancement requires macOS 26 or later.");
    }
    return EXIT_SUCCESS;
}
