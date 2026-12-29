/*
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#pragma once

#include <stddef.h>
#include <stdint.h>

// Sammy adaptation: independent 16 kHz mono blocks shared with server/voice-adpcm.ts.
// Output requires 4 + n/2 bytes. The caller supplies 1 to 2048 samples.
size_t muse_adpcm_packet(const int16_t *pcm, size_t n, uint8_t *out);

// Decode one independent packet into caller-owned mono PCM16. Zero is invalid.
size_t muse_adpcm_unpack(const uint8_t *in, size_t size, int16_t *pcm, size_t capacity);
