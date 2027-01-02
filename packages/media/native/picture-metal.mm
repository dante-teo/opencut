#import <AVFoundation/AVFoundation.h>
#import <Accelerate/Accelerate.h>
#import <Metal/Metal.h>
#import <MetalPerformanceShaders/MetalPerformanceShaders.h>
#import <VideoToolbox/VideoToolbox.h>
#import <sys/stat.h>
#import "picture-shaders.h"

static void require(bool ok, NSString *reason) {
    if (!ok) {
        fprintf(stderr, "%s\n", reason.UTF8String ?: "Metal picture failed");
        exit(1);
    }
}

static NSDictionary *message() {
    uint32_t size;
    if (!fread(&size, sizeof(size), 1, stdin)) return nil;
    require(size && size <= 4 * 1024 * 1024, @"Invalid picture message size");
    NSMutableData *bytes = [NSMutableData dataWithLength:size];
    require(fread(bytes.mutableBytes, 1, size, stdin) == size, @"Incomplete picture message");
    id value = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
    require([value isKindOfClass:NSDictionary.class], @"Invalid picture message");
    return value;
}

@interface Cursor : NSObject
- (CVPixelBufferRef)read:(NSString *)path time:(CMTime)time step:(CMTime)step;
@end

@implementation Cursor {
    AVAssetReader *reader;
    AVAssetReaderTrackOutput *output;
    CMSampleBufferRef sample;
    CMTime position;
}
- (void)dealloc {
    if (sample) CFRelease(sample);
    [reader cancelReading];
}
- (CVPixelBufferRef)read:(NSString *)path time:(CMTime)time step:(CMTime)step {
    if (sample && CMTimeCompare(position, time) == 0)
        return CMSampleBufferGetImageBuffer(sample);
    if (!sample || CMTimeCompare(position, time) >= 0 ||
        CMTimeCompare(CMTimeSubtract(time, position), CMTimeMultiply(step, 6)) > 0) {
        [reader cancelReading];
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:[NSURL fileURLWithPath:path] options:nil];
        NSError *error = nil;
        reader = [[AVAssetReader alloc] initWithAsset:asset error:&error];
        require(reader != nil, error.localizedDescription);
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        NSArray *tracks = [asset tracksWithMediaType:AVMediaTypeVideo];
        require(tracks.count == 1, @"Ambiguous video track");
        NSArray *formats = [tracks.firstObject formatDescriptions];
#pragma clang diagnostic pop
        require(formats.count == 1 &&
                VTIsHardwareDecodeSupported(CMFormatDescriptionGetMediaSubType(
                    (__bridge CMFormatDescriptionRef)formats.firstObject)), @"Unsupported decoder");
        output = [AVAssetReaderTrackOutput assetReaderTrackOutputWithTrack:tracks.firstObject
            outputSettings:@{
                (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
                (id)kCVPixelBufferMetalCompatibilityKey: @YES,
                (id)kCVPixelBufferIOSurfacePropertiesKey: @{}
            }];
        output.alwaysCopiesSampleData = NO;
        require([reader canAddOutput:output], @"Unsupported video format");
        [reader addOutput:output];
        reader.timeRange = CMTimeRangeMake(time, kCMTimePositiveInfinity);
        require([reader startReading], reader.error.localizedDescription);
    }
    do {
        if (sample) CFRelease(sample);
        sample = [output copyNextSampleBuffer];
        require(sample != nil, reader.error.localizedDescription ?: @"Missing video sample");
        position = CMSampleBufferGetPresentationTimeStamp(sample);
    } while (CMTimeCompare(position, time) < 0);
    require(CMTimeCompare(position, time) == 0 &&
            (!CMTIME_IS_NUMERIC(CMSampleBufferGetDuration(sample)) ||
             CMTimeCompare(CMSampleBufferGetDuration(sample), step) == 0),
            [NSString stringWithFormat:@"Expected %.9f + %.9f, decoded %.9f + %.9f",
              CMTimeGetSeconds(time), CMTimeGetSeconds(step), CMTimeGetSeconds(position),
              CMTimeGetSeconds(CMSampleBufferGetDuration(sample))]);
    return CMSampleBufferGetImageBuffer(sample);
}
@end

typedef id<MTLTexture> Texture;
static constexpr int frameSlots = 3;

@interface OCPicture : NSObject
- (void)render:(NSDictionary *)plan;
@end

@implementation OCPicture {
    id<MTLDevice> device;
    id<MTLCommandQueue> queue;
    id<MTLRenderPipelineState> pipeline, antialias;
    MTLRenderPipelineDescriptor *multisample;
    Texture edges;
    id<MTLComputePipelineState> delivery;
    MPSImageLanczosScale *scale;
    CVMetalTextureCacheRef cache;
    NSMutableDictionary<NSString *, Cursor *> *readers;
    NSMutableDictionary<NSString *, id> *rasters;
    NSMutableDictionary<NSString *, id> *scaled;
    Texture canvas;
    id<MTLBuffer> buffers[frameSlots];
    dispatch_queue_t writer;
}

- (instancetype)init {
    if (!(self = [super init])) return nil;
    device = MTLCreateSystemDefaultDevice();
    require(device != nil, @"No Metal device");
    queue = [device newCommandQueue];
    NSError *error = nil;
    id<MTLLibrary> lib = [device newLibraryWithSource:pictureShaders options:nil error:&error];
    require(lib != nil, error.localizedDescription);
    MTLRenderPipelineDescriptor *desc = [MTLRenderPipelineDescriptor new];
    desc.vertexFunction = [lib newFunctionWithName:@"pictureVertex"];
    desc.fragmentFunction = [lib newFunctionWithName:@"composite"];
    MTLRenderPipelineColorAttachmentDescriptor *color = desc.colorAttachments[0];
    color.pixelFormat = MTLPixelFormatRGBA8Unorm;
    color.blendingEnabled = YES;
    color.sourceRGBBlendFactor = color.sourceAlphaBlendFactor = MTLBlendFactorOne;
    color.destinationRGBBlendFactor = color.destinationAlphaBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    pipeline = [device newRenderPipelineStateWithDescriptor:desc error:&error];
    require(pipeline != nil, error.localizedDescription);
    multisample = desc;
    multisample.rasterSampleCount = 4;
    delivery = [device newComputePipelineStateWithFunction:[lib newFunctionWithName:@"delivery"] error:&error];
    require(delivery != nil, error.localizedDescription);
    scale = [[MPSImageLanczosScale alloc] initWithDevice:device];
    require(CVMetalTextureCacheCreate(NULL, NULL, device, NULL, &cache) == kCVReturnSuccess,
            @"Cannot create Metal texture cache");
    writer = dispatch_queue_create("opencut.picture.write", DISPATCH_QUEUE_SERIAL);
    readers = [NSMutableDictionary dictionary];
    rasters = [NSMutableDictionary dictionary];
    scaled = [NSMutableDictionary dictionary];
    return self;
}

- (void)dealloc {
    if (cache) CFRelease(cache);
}

- (Texture)texture:(MTLPixelFormat)format width:(NSUInteger)w height:(NSUInteger)h usage:(MTLTextureUsage)usage {
    require(w && h && w <= 8192 && h <= 8192 && w*h <= 3840*2160, @"Unsupported texture size");
    MTLTextureDescriptor *desc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:format
        width:w height:h mipmapped:NO];
    desc.usage = usage;
    desc.storageMode = usage == MTLTextureUsageShaderRead ? MTLStorageModeShared : MTLStorageModePrivate;
    Texture texture = [device newTextureWithDescriptor:desc];
    require(texture != nil, @"Cannot allocate Metal texture");
    return texture;
}

- (Texture)plane:(CVPixelBufferRef)pixel index:(int)i retain:(NSMutableArray *)keep {
    CVMetalTextureRef result = NULL;
    require(CVMetalTextureCacheCreateTextureFromImage(NULL, cache, pixel, NULL,
        i ? MTLPixelFormatRG8Unorm : MTLPixelFormatR8Unorm, CVPixelBufferGetWidthOfPlane(pixel, i),
        CVPixelBufferGetHeightOfPlane(pixel, i), i, &result) == kCVReturnSuccess, @"Cannot map video plane");
    Texture texture = CVMetalTextureGetTexture(result);
    [keep addObject:CFBridgingRelease(result)];
    return texture;
}

- (Texture)raster:(NSDictionary *)layer {
    NSString *key = layer[@"id"];
    if (layer[@"width"]) {
        NSUInteger w = [layer[@"width"] unsignedIntegerValue], h = [layer[@"height"] unsignedIntegerValue];
        Texture texture = [self texture:MTLPixelFormatRGBA8Unorm width:w height:h usage:MTLTextureUsageShaderRead];
        NSMutableData *data = [NSMutableData dataWithLength:w*h*4];
        require(fread(data.mutableBytes, 1, data.length, stdin) == data.length, @"Incomplete raster");
        vImage_Buffer image = {data.mutableBytes, h, w, w*4};
        require(vImagePremultiplyData_RGBA8888(&image, &image, kvImageNoFlags) == kvImageNoError,
                @"Cannot premultiply graphic");
        [texture replaceRegion:MTLRegionMake2D(0,0,w,h) mipmapLevel:0 withBytes:data.bytes bytesPerRow:w*4];
        rasters[key] = texture;
    }
    require(rasters[key] != nil, @"Missing graphic");
    return rasters[key];
}

- (Texture)resize:(Texture)src width:(NSUInteger)w height:(NSUInteger)h
              key:(NSString *)key command:(id<MTLCommandBuffer>)command {
    if (w >= src.width && h >= src.height) return src;
    Texture dest = scaled[key];
    if (dest.width != w || dest.height != h || dest.pixelFormat != src.pixelFormat) {
        dest = [self texture:src.pixelFormat width:w height:h
                       usage:MTLTextureUsageShaderRead | MTLTextureUsageShaderWrite];
        scaled[key] = dest;
    }
    [scale encodeToCommandBuffer:command sourceTexture:src destinationTexture:dest];
    return dest;
}

- (void)drawLayers:(NSArray *)layers textures:(NSArray<Texture> *)textures
        background:(uint32_t)bg smoothEdges:(bool)smoothEdges command:(id<MTLCommandBuffer>)command {
    NSUInteger w = canvas.width, h = canvas.height;
    MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
    if (smoothEdges && !edges) {
        if (!antialias) {
            NSError *error = nil;
            antialias = [device newRenderPipelineStateWithDescriptor:multisample error:&error];
            require(antialias != nil, error.localizedDescription);
        }
        MTLTextureDescriptor *desc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:
            canvas.pixelFormat width:w height:h mipmapped:NO];
        desc.textureType = MTLTextureType2DMultisample;
        desc.sampleCount = multisample.rasterSampleCount;
        desc.storageMode = MTLStorageModeMemoryless;
        desc.usage = MTLTextureUsageRenderTarget;
        edges = [device newTextureWithDescriptor:desc];
        require(edges != nil, @"Cannot allocate antialiasing target");
    }
    pass.colorAttachments[0].texture = smoothEdges ? edges : canvas;
    pass.colorAttachments[0].loadAction = MTLLoadActionClear;
    pass.colorAttachments[0].storeAction = smoothEdges ? MTLStoreActionMultisampleResolve : MTLStoreActionStore;
    if (smoothEdges) pass.colorAttachments[0].resolveTexture = canvas;
    pass.colorAttachments[0].clearColor = MTLClearColorMake((bg>>16)/255., ((bg>>8)&255)/255., (bg&255)/255., 1);
    id<MTLRenderCommandEncoder> encoder = [command renderCommandEncoderWithDescriptor:pass];
    [encoder setRenderPipelineState:smoothEdges ? antialias : pipeline];
    NSUInteger index = 0;
    for (NSDictionary *item in layers) {
        NSArray *values = item[@"rect"];
        float layer[16] = {(float)w, (float)h};
        for (int i=0; i<14; i++) layer[i+2] = [values[i] floatValue];
        [encoder setVertexBytes:&layer length:sizeof(layer) atIndex:0];
        [encoder setFragmentBytes:&layer length:sizeof(layer) atIndex:0];
        [encoder setFragmentTexture:textures[index++] atIndex:0];
        [encoder setFragmentTexture:textures[index++] atIndex:1];
        [encoder drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
    }
    [encoder endEncoding];
}

- (id<MTLBuffer>)outputBuffer:(int)slot bytes:(NSUInteger)bytes video:(bool)video
                      command:(id<MTLCommandBuffer>)command {
    NSUInteger w = canvas.width, h = canvas.height;
    id<MTLBuffer> buffer = buffers[slot];
    if (buffer.length < bytes) {
        buffer = [device newBufferWithLength:bytes options:MTLResourceStorageModeShared];
        buffers[slot] = buffer;
    }
    require(buffer != nil, @"Cannot allocate delivery buffer");
    if (video) {
        id<MTLComputeCommandEncoder> convert = [command computeCommandEncoder];
        [convert setComputePipelineState:delivery];
        [convert setTexture:canvas atIndex:0];
        [convert setBuffer:buffer offset:0 atIndex:0];
        [convert dispatchThreads:MTLSizeMake(w/2,h/2,1) threadsPerThreadgroup:MTLSizeMake(16,16,1)];
        [convert endEncoding];
    } else {
        id<MTLBlitCommandEncoder> copy = [command blitCommandEncoder];
        [copy copyFromTexture:canvas sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0,0,0)
            sourceSize:MTLSizeMake(w,h,1) toBuffer:buffer destinationOffset:0
            destinationBytesPerRow:w*4 destinationBytesPerImage:bytes];
        [copy endEncoding];
    }
    return buffer;
}

- (void)render:(NSDictionary *)plan {
    NSUInteger w = [plan[@"width"] unsignedIntegerValue], h = [plan[@"height"] unsignedIntegerValue];
    int frames = [plan[@"frames"] intValue];
    CMTime step = CMTimeMake([plan[@"denominator"] intValue], [plan[@"numerator"] intValue]);
    NSString *pipe = plan[@"pipe"];
    require(w && h && !(w%2 || h%2) && frames > 0 && (pipe || frames == 1), @"Invalid canvas");
    if (canvas.width != w || canvas.height != h) {
        canvas = [self texture:MTLPixelFormatRGBA8Unorm width:w height:h
                         usage:MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead];
        edges = nil;
        for (int i=0; i<frameSlots; i++) buffers[i] = nil;
    }
    if (pipe) require(mkfifo(pipe.fileSystemRepresentation, 0600) == 0, @"Cannot create picture pipe");
    putchar('R');
    fflush(stdout);
    FILE *file = pipe ? fopen(pipe.fileSystemRepresentation, "wb") : stdout;
    require(file != NULL, @"Cannot open picture pipe");
    NSUInteger bytes = pipe ? w*h*3/2 : w*h*4;
    uint32_t bg = [plan[@"background"] unsignedIntValue];
    __block double gpuTime = 0;
    dispatch_semaphore_t slots = dispatch_semaphore_create(frameSlots);
    for (int n=0; n<frames; n++) @autoreleasepool {
        NSDictionary *data = message();
        require(data != nil, @"Missing frame");
        dispatch_semaphore_wait(slots, DISPATCH_TIME_FOREVER);
        id<MTLCommandBuffer> command = [queue commandBuffer];
        NSMutableArray *keep = [NSMutableArray array];
        NSArray *layers = data[@"layers"];
        NSMutableArray *textures = [NSMutableArray array];
        NSMutableDictionary *active = [NSMutableDictionary dictionary];
        NSMutableDictionary<NSArray *, NSArray *> *planes = [NSMutableDictionary dictionary];
        NSMutableSet *used = [NSMutableSet set];
        bool smoothEdges = false;
        for (NSDictionary *item in layers) {
            NSArray *rect = item[@"rect"];
            require(rect.count == 14, @"Invalid placement");
            smoothEdges |= [rect[7] floatValue] != 0;
            for (int i=0; i<4 && !smoothEdges; i++) {
                float value = [rect[i] floatValue];
                smoothEdges = value != roundf(value);
            }
            NSString *key = item[@"id"];
            [used addObject:key];
            Texture source, chroma = nil;
            NSArray *variant = nil;
            if (item[@"path"]) {
                [rasters removeObjectForKey:key];
                NSString *address = item[@"stream"];
                variant = @[address, item[@"sw"], item[@"sh"]];
                if (planes[variant]) {
                    [textures addObjectsFromArray:planes[variant]];
                    continue;
                }
                Cursor *cursor = active[address] ?: readers[address] ?: [Cursor new];
                active[address] = cursor;
                CMTime time = CMTimeMultiply(step, [item[@"frame"] intValue]);
                CVPixelBufferRef pixel = [cursor read:item[@"path"] time:time step:step];
                require(pixel && CVPixelBufferGetWidth(pixel) == [item[@"width"] unsignedIntegerValue] &&
                    CVPixelBufferGetHeight(pixel) == [item[@"height"] unsignedIntegerValue] &&
                    CVPixelBufferGetPixelFormatType(pixel) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                    @"Unexpected video dimensions or range");
                [keep addObject:(__bridge id)pixel];
                source = [self plane:pixel index:0 retain:keep];
                chroma = [self plane:pixel index:1 retain:keep];
            } else source = [self raster:item];
            NSUInteger sw = [item[@"sw"] unsignedIntegerValue], sh = [item[@"sh"] unsignedIntegerValue];
            source = [self resize:source width:sw height:sh key:key command:command];
            if (chroma) {
                NSString *uvKey = [key stringByAppendingString:@"uv"];
                [used addObject:uvKey];
                chroma = [self resize:chroma width:(sw+1)/2 height:(sh+1)/2
                                  key:uvKey command:command];
                planes[variant] = @[source, chroma];
            }
            [textures addObject:source];
            [textures addObject:chroma ?: source];
        }
        readers = active;
        for (NSString *key in scaled.allKeys) if (![used containsObject:key]) [scaled removeObjectForKey:key];
        for (NSString *key in rasters.allKeys) if (![used containsObject:key]) [rasters removeObjectForKey:key];
        [self drawLayers:layers textures:textures background:bg smoothEdges:smoothEdges command:command];
        id<MTLBuffer> buffer = [self outputBuffer:n%frameSlots bytes:bytes video:(pipe != nil) command:command];
        [command commit];
        dispatch_async(writer, ^{
            [command waitUntilCompleted];
            require(command.status == MTLCommandBufferStatusCompleted, command.error.localizedDescription);
            gpuTime += command.GPUEndTime - command.GPUStartTime;
            [keep removeAllObjects];
            require(fwrite(buffer.contents, 1, bytes, file) == bytes, @"Picture write failed");
            dispatch_semaphore_signal(slots);
        });
    }
    dispatch_sync(writer, ^{});
    require((pipe ? fclose(file) : fflush(file)) == 0, @"Picture flush failed");
    if (pipe) {
        [rasters removeAllObjects];
        [readers removeAllObjects];
    }
    if (getenv("OPENCUT_PICTURE_PROFILE"))
        fprintf(stderr, "Metal picture %d frames GPU %.3f ms allocated %.2f MiB\n",
                frames, gpuTime * 1000, device.currentAllocatedSize / 1048576.);
    putchar('D');
    fflush(stdout);
}
@end

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--version")) {
        puts(OPENCUT_VERSION);
        return 0;
    }
    @autoreleasepool {
        pid_t parent = getppid();
        if (parent == 1) return 1;
        __attribute__((objc_precise_lifetime)) dispatch_source_t watch = dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC,
            parent, DISPATCH_PROC_EXIT, dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0));
        dispatch_source_set_event_handler(watch, ^{ _exit(1); });
        dispatch_resume(watch);
        OCPicture *picture = [OCPicture new];
        while (true) @autoreleasepool {
            NSDictionary *plan = message();
            if (!plan) return 0;
            [picture render:plan];
        }
    }
}
