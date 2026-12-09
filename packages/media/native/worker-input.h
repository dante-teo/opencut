#pragma once
#import <Foundation/Foundation.h>
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>

extern NSString *const workerName;

static inline _Noreturn void fail(NSString *message) {
    fprintf(stderr, "%s\n", message.UTF8String);
    exit(EXIT_FAILURE);
}

static inline int64_t integer(const char *text, int64_t minimum, int64_t maximum) {
    char *end;
    errno = 0;
    long long value = strtoll(text, &end, 10);
    if (errno || text == end || *end || value < minimum || value > maximum)
        fail([NSString stringWithFormat:@"Invalid %@ worker integer.", workerName]);
    return value;
}

static inline double parseDecimal(const char *text, double minimum, double maximum) {
    char *end;
    double value = strtod(text, &end);
    if (text == end || *end || !isfinite(value) || value < minimum || value > maximum)
        fail([NSString stringWithFormat:@"Invalid %@ worker number.", workerName]);
    return value;
}

typedef struct {
    int64_t pts;
    double score;
} FrameTiming;

static inline BOOL readTiming(FILE *metadata, int64_t expected, FrameTiming *timing, NSString *qualifier) {
    char line[256];
    if (!fgets(line, sizeof(line), metadata)) {
        if (ferror(metadata)) fail([NSString stringWithFormat:@"Cannot read decoded%@ frame timing.", qualifier]);
        return NO;
    }
    long long frame, pts;
    double score;
    if (sscanf(line, "frame:%lld pts:%lld", &frame, &pts) != 2 || frame != expected ||
        !fgets(line, sizeof(line), metadata) ||
        sscanf(line, "lavfi.scd.score=%lf", &score) != 1 || !isfinite(score))
        fail([NSString stringWithFormat:@"Decoded%@ frame timing or scene scores are missing.", qualifier]);
    *timing = (FrameTiming){pts, score};
    return YES;
}
