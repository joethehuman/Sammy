#pragma once
#include "esp_codec_dev.h"
#include "esp_err.h"
esp_err_t muse_board_audio_init(esp_codec_dev_handle_t *spk, esp_codec_dev_handle_t *mic);
esp_err_t muse_board_audio_suspend(void);
esp_err_t muse_board_audio_resume(void);
bool muse_board_mic_read(int16_t *samples, size_t bytes);
esp_err_t muse_board_mic_restart(void);
#include "driver/i2s_common.h"
esp_err_t muse_audio_attach_tx(i2s_chan_handle_t tx);
size_t muse_audio_tx_note_begin(size_t frames);
void muse_audio_tx_note_write(const int16_t *mono, size_t frames, bool mute);
size_t muse_audio_speaker_clear(int16_t *keep, size_t max);
