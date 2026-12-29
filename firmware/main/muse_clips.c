#include "muse_clips.h"

#define DECLARE(line, voice) \
    extern const uint8_t line##_##voice##_start[] asm("_binary_" #line "_" #voice "_ima_start"); \
    extern const uint8_t line##_##voice##_end[] asm("_binary_" #line "_" #voice "_ima_end");
#define RECORDINGS(voice) \
    DECLARE(greeting, voice) DECLARE(missed, voice) DECLARE(connect, voice)
MUSE_RECORDINGS(RECORDINGS)
#undef RECORDINGS
#undef DECLARE

#define CLIP(line, voice) { line##_##voice##_start, line##_##voice##_end }
#define ENTRY(name, voice) \
    { #name, { [CLIP_GREETING] = CLIP(greeting, voice), \
               [CLIP_MISSED] = CLIP(missed, voice), \
               [CLIP_CONNECT] = CLIP(connect, voice) } },
#ifdef SAMMY_PRIVATE_PROMPTS
#define ROW(name) ENTRY(name, name)
#else
#define ROW(name) ENTRY(name, default)
#endif
static const struct {
    const char *name;
    muse_clip_t clips[CLIP_CONNECT + 1];
} recordings[] = { MUSE_VOICES(ROW) };
#undef ROW
#undef ENTRY
#undef CLIP

// Pointers refer only to flash, never to a transient JSON value.
const char *muse_clip_voice(const char *voice)
{
    if (voice) for (size_t i = 0; i < sizeof(recordings) / sizeof(recordings[0]); ++i)
        if (!strcmp(voice, recordings[i].name)) return recordings[i].name;
    return NULL;
}

bool muse_clip_start(muse_local_t *local, muse_clip_kind_t kind, const char *voice)
{
    if (!voice || kind <= CLIP_NONE || kind > CLIP_CONNECT) return false;
    for (size_t i = 0; i < sizeof(recordings) / sizeof(recordings[0]); ++i) {
        if (strcmp(voice, recordings[i].name)) continue;
        muse_clip_t clip = recordings[i].clips[kind];
        size_t size = clip.end - clip.start;
        if (!size || size % CLIP_BYTES) return false;
        *local = (muse_local_t){ .kind = kind, .clip = clip };
        return true;
    }
    return false;
}
