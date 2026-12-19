#pragma once
#include <stdio.h>
#include <CoreVideo/CoreVideo.h>

typedef enum { ReadPixels, WritePixels } PixelTransferDirection;

uint8_t *allocatePixelTransferScratch(OSType format, size_t width);
void transferPixels(FILE *file, CVPixelBufferRef buffer, PixelTransferDirection direction, uint8_t *scratch);
