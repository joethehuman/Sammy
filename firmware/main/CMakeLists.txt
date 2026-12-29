set(sammy_prompts greeting_default.ima missed_default.ima connect_default.ima)
if("$ENV{SAMMY_PRIVATE_PROMPTS}" STREQUAL "1")
    set(sammy_prompts)
    foreach(voice marin cedar coral echo ash shimmer sage)
        foreach(line greeting missed connect)
            list(APPEND sammy_prompts "../private-prompts/${line}_${voice}.ima")
        endforeach()
    endforeach()
endif()

idf_component_register(SRCS "swipe_trace.c" "display_dma.c" "family_pair.c" "battery.c" "muse_sammy.c" "sammy_sleep.c" "muse_buttons.c" "muse_voice.c" "muse_clips.c" "muse/muse_board_audio.c" "muse/muse_adpcm.c" "muse/muse_audio_dma.c" "muse/muse_audio_tx.c" "muse/muse_audio_tx_esp.c" "muse/muse_pmu.c" "device_screen.c" "schedule_icon.c" "sammy.c" "sammy_swims.c" "sammy_wifi.c" "wifi_screen.c" "wifi_phone.c" "voice_link.c" "voice_usb.c"
    "game_audio_synth.c" "sammy_hoops.c" "../art/fonts/swims_title_40.c" "../art/fonts/game_font_16.c" "../art/fonts/game_font_24.c" "../art/fonts/game_font_30.c"
    "../art/fonts/timer_digits_52.c" "../art/fonts/settings_font_24.c"
    EMBED_FILES "sammy.atlas" "swims.atlas" "hoops.atlas" "device-duplex.ima" ${sammy_prompts}
    INCLUDE_DIRS "."
    REQUIRES esp_driver_i2c esp_driver_gpio esp_driver_usb_serial_jtag esp_event esp_http_client esp_http_server esp_hw_support
             esp_netif esp_pm esp_timer esp_wifi espressif__zlib http_parser json mbedtls nvs_flash tcp_transport
    PRIV_REQUIRES esp_app_format)
# IDF 5.5.5 can print the entire bearer-authenticated upgrade request on a
# failed socket write. Eliminate those format strings even if log levels change.
idf_component_get_property(transport_dir tcp_transport COMPONENT_DIR)
idf_component_get_property(transport_lib tcp_transport COMPONENT_LIB)
set_property(SOURCE "${transport_dir}/transport_ws.c" TARGET_DIRECTORY ${transport_lib}
             APPEND PROPERTY COMPILE_DEFINITIONS LOG_LOCAL_LEVEL=0)

# The board package configures its LCD internally. Change only the draw-buffer profile.
target_link_options(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_lv_adapter_register_display,-u,__wrap_esp_lv_adapter_register_display")

target_compile_definitions(${COMPONENT_LIB} PRIVATE SAMMY_APP_ORIGIN="${SAMMY_APP_ORIGIN}")

if("$ENV{SAMMY_PRIVATE_PROMPTS}" STREQUAL "1")
    target_compile_definitions(${COMPONENT_LIB} PRIVATE SAMMY_PRIVATE_PROMPTS=1)
endif()

if(SAMMY_SWIPE_TRACE)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE SAMMY_SWIPE_TRACE=1)
endif()
