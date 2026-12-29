// Convert one raw 16 kHz mono s16le file to or from Sammy's independent IMA
// packets. Write to a fresh output file and keep it only on successful exit.
#include <stdio.h>
#include <string.h>
#include "../main/muse/muse_adpcm.h"

static int fail(const char *message)
{
    fprintf(stderr, "%s\n", message);
    return 1;
}

int main(int argc, char **argv)
{
    if (argc != 3 || (strcmp(argv[1], "encode") && strcmp(argv[1], "decode")) ||
        (strcmp(argv[2], "clip") && strcmp(argv[2], "fixture")))
        return fail("Usage: voice-clip encode|decode clip|fixture < input > output");

    const int encode = !strcmp(argv[1], "encode");
    const int fixture = !strcmp(argv[2], "fixture");
    const size_t samples = fixture ? 640 : 160;
    const size_t packed_bytes = 4 + samples / 2;
    const size_t raw_bytes = 2 * samples;
    const size_t input_bytes = encode ? raw_bytes : packed_bytes;
    uint8_t raw[1280], packed[324];
    int16_t pcm[640];
    size_t blocks = 0;

    for (;;) {
        const size_t read = fread(encode ? raw : packed, 1, input_bytes, stdin);
        if (!read && feof(stdin)) break;
        if (read != input_bytes) return fail("Incomplete input block.");
        if (encode) {
            for (size_t i = 0; i < samples; i++)
                pcm[i] = (int16_t)(raw[2*i] | (raw[2*i+1] << 8));
            if (muse_adpcm_packet(pcm, samples, packed) != packed_bytes)
                return fail("Cannot pack block.");
        } else {
            if (muse_adpcm_unpack(packed, packed_bytes, pcm, samples) != samples)
                return fail("Invalid IMA packet.");
            for (size_t i = 0; i < samples; i++) {
                raw[2*i] = (uint8_t)pcm[i];
                raw[2*i+1] = (uint16_t)pcm[i] >> 8;
            }
        }
        size_t output_bytes = encode ? packed_bytes : raw_bytes;
        if (fwrite(encode ? packed : raw, 1, output_bytes, stdout) != output_bytes)
            return fail("Cannot write output block.");
        ++blocks;
    }
    if (ferror(stdin) || fflush(stdout)) return fail("I/O failed.");
    if (!blocks) return fail("Empty input.");
    if (fixture && blocks != 300) return fail("The duplex fixture must be exactly 12 seconds.");
    return 0;
}
