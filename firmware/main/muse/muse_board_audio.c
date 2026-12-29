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

/* Adapted for Sammy on ESP-IDF 5.5.5. */
#include "muse_board_audio.h"
#include "muse_audio_dma.h"
#include "bsp/esp-bsp.h"
#include "driver/i2s_std.h"
#include "esp_codec_dev_defaults.h"
#include "esp_check.h"
#define MUSE_AUDIO_RATE 16000
static const char *TAG = "muse_audio";
static i2s_chan_handle_t tx, rx;
static const audio_codec_if_t *dac, *adc;
static bool tx_stopped, rx_stopped;
/*
 * ES8311 plays and the ES7210 records (MIC1 and MIC2, two slots of plain
 * I2S: with fewer than three mics esp_codec_dev keeps it out of TDM), on one
 * duplex I2S bus with MCLK. The board makes the channels itself rather than
 * through bsp_audio_init(), which takes no channel config and so leaves
 * ESP-IDF's 6 x 240 frames of DMA (90 ms): live reply audio wants
 * 3 x 160 (30 ms each way, muse_audio_dma.h). The codecs are set up as the
 * BSP's bsp_audio_codec_speaker_init() / _microphone_init() do, and the
 * channels in the format muse_audio opens them in (16-bit stereo at 16 kHz),
 * so opening never reallocates their buffers.
 */
esp_err_t muse_board_audio_init(esp_codec_dev_handle_t *spk, esp_codec_dev_handle_t *mic)
{
    i2s_chan_config_t chan_cfg = I2S_CHANNEL_DEFAULT_CONFIG(CONFIG_BSP_I2S_NUM, I2S_ROLE_MASTER);
    chan_cfg.auto_clear = true;
    /* Live reply audio: 30 ms of DMA each way, not ESP-IDF's 90 (muse_audio_dma.h). */
    chan_cfg.dma_desc_num = MUSE_AUDIO_DMA_LIVE_DESC;
    chan_cfg.dma_frame_num = MUSE_AUDIO_DMA_LIVE_FRAMES;
    ESP_RETURN_ON_ERROR(i2s_new_channel(&chan_cfg, &tx, &rx), TAG, "i2s channel");
    const i2s_std_config_t std_cfg = {
        .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(MUSE_AUDIO_RATE),
        .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
        .gpio_cfg = {
            .mclk = BSP_I2S_MCLK,
            .bclk = BSP_I2S_SCLK,
            .ws = BSP_I2S_LCLK,
            .dout = BSP_I2S_DOUT,
            .din = BSP_I2S_DSIN,
        },
    };
    ESP_RETURN_ON_ERROR(i2s_channel_init_std_mode(tx, &std_cfg), TAG, "i2s tx");
    ESP_RETURN_ON_ERROR(i2s_channel_init_std_mode(rx, &std_cfg), TAG, "i2s rx");
    ESP_RETURN_ON_ERROR(muse_audio_attach_tx(tx), TAG, "attach DMA clear");
    ESP_RETURN_ON_ERROR(i2s_channel_enable(tx), TAG, "i2s tx on");
    ESP_RETURN_ON_ERROR(i2s_channel_enable(rx), TAG, "i2s rx on");

    i2c_master_bus_handle_t i2c = bsp_i2c_get_handle();
    audio_codec_i2s_cfg_t i2s_cfg = { .port = CONFIG_BSP_I2S_NUM, .rx_handle = rx, .tx_handle = tx };
    const audio_codec_data_if_t *data_if = audio_codec_new_i2s_data(&i2s_cfg);
    audio_codec_i2c_cfg_t dac_i2c = { .port = BSP_I2C_NUM, .addr = ES8311_CODEC_DEFAULT_ADDR, .bus_handle = i2c };
    const audio_codec_ctrl_if_t *dac_ctrl = audio_codec_new_i2c_ctrl(&dac_i2c);
    audio_codec_i2c_cfg_t adc_i2c = { .port = BSP_I2C_NUM, .addr = ES7210_CODEC_DEFAULT_ADDR, .bus_handle = i2c };
    const audio_codec_ctrl_if_t *adc_ctrl = audio_codec_new_i2c_ctrl(&adc_i2c);
    const audio_codec_gpio_if_t *gpio_if = audio_codec_new_gpio();
    ESP_RETURN_ON_FALSE(i2c && data_if && dac_ctrl && adc_ctrl && gpio_if, ESP_ERR_NO_MEM, TAG, "codec interfaces");

    es8311_codec_cfg_t es8311_cfg = {
        .ctrl_if = dac_ctrl,
        .gpio_if = gpio_if,
        .codec_mode = ESP_CODEC_DEV_WORK_MODE_DAC,
        .pa_pin = BSP_POWER_AMP_IO,
        .use_mclk = true,
        .hw_gain = { .pa_voltage = 5.0, .codec_dac_voltage = 3.3 },
    };
    dac = es8311_codec_new(&es8311_cfg);
    ESP_RETURN_ON_FALSE(dac, ESP_FAIL, TAG, "ES8311 not responding");
    es7210_codec_cfg_t es7210_cfg = { .ctrl_if = adc_ctrl };   /* MIC1 and MIC2, as the BSP's */
    adc = es7210_codec_new(&es7210_cfg);
    ESP_RETURN_ON_FALSE(adc, ESP_FAIL, TAG, "ES7210 not responding");

    esp_codec_dev_cfg_t out_cfg = { .dev_type = ESP_CODEC_DEV_TYPE_OUT, .codec_if = dac, .data_if = data_if };
    esp_codec_dev_cfg_t in_cfg = { .dev_type = ESP_CODEC_DEV_TYPE_IN, .codec_if = adc, .data_if = data_if };
    *spk = esp_codec_dev_new(&out_cfg);
    *mic = esp_codec_dev_new(&in_cfg);
    return *spk && *mic ? ESP_OK : ESP_FAIL;
}

// The codec wrapper waits up to a second per DMA buffer and drops the byte
// count. Bound a stalled 10 ms buffer and never use a partial read.
bool muse_board_mic_read(int16_t *samples, size_t bytes)
{
    size_t got = 0;
    return !rx_stopped && i2s_channel_read(rx, samples, bytes, &got, 100) == ESP_OK && got == bytes;
}

// Called only by the reader between reads with standby excluded. Enabling
// RX flushes its DMA queue. Keep TX, its clock, and both codecs running.
esp_err_t muse_board_mic_restart(void)
{
    if (!rx_stopped) {
        ESP_RETURN_ON_ERROR(i2s_channel_disable(rx), TAG, "reset RX");
        rx_stopped = true;
    }
    ESP_RETURN_ON_ERROR(i2s_channel_enable(rx), TAG, "restart RX");
    rx_stopped = false;
    return ESP_OK;
}

// The voice task serializes these with all reads and writes. Keep the codec
// devices, duplex format, DMA buffers and TX callbacks allocated in standby.
esp_err_t muse_board_audio_suspend(void)
{
    // The ES8311 driver mutes and turns off the PA before stopping its clock.
    ESP_RETURN_ON_ERROR(dac->enable(dac, false), TAG, "suspend speaker");
    ESP_RETURN_ON_ERROR(adc->enable(adc, false), TAG, "suspend microphones");
    if (!rx_stopped) ESP_RETURN_ON_ERROR(i2s_channel_disable(rx), TAG, "stop RX");
    rx_stopped = true;
    ESP_RETURN_ON_ERROR(i2s_channel_disable(tx), TAG, "stop TX");
    tx_stopped = true;
    return ESP_OK;
}

esp_err_t muse_board_audio_resume(void)
{
    // Also recover from a partial suspend or resume. The codec enable calls
    // are idempotent, but enabling a running I2S channel is an error.
    if (tx_stopped) {
        ESP_RETURN_ON_ERROR(i2s_channel_enable(tx), TAG, "start TX");
        tx_stopped = false;
    }
    if (rx_stopped) {
        ESP_RETURN_ON_ERROR(i2s_channel_enable(rx), TAG, "start RX");
        rx_stopped = false;
    }
    esp_codec_dev_sample_info_t fmt = { .sample_rate = MUSE_AUDIO_RATE, .channel = 2, .bits_per_sample = 16 };
    ESP_RETURN_ON_ERROR(adc->set_fs(adc, &fmt), TAG, "microphone format");
    ESP_RETURN_ON_ERROR(adc->enable(adc, true), TAG, "resume microphones");
    ESP_RETURN_ON_ERROR(dac->set_fs(dac, &fmt), TAG, "speaker format");
    ESP_RETURN_ON_ERROR(dac->enable(dac, true), TAG, "resume speaker");
    return ESP_OK;
}
