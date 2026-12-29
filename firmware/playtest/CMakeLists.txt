cmake_minimum_required(VERSION 3.20)
project(SammyGames LANGUAGES C OBJC ASM)

set(LVGL_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../managed_components/lvgl__lvgl" CACHE PATH "Pinned LVGL 9.5.0 sources")
if(NOT EXISTS "${LVGL_DIR}/lvgl.h")
    message(FATAL_ERROR "Build the firmware once to install LVGL, or pass -DLVGL_DIR=/path/to/lvgl-9.5.0")
endif()

set(LV_BUILD_CONF_DIR "${CMAKE_CURRENT_SOURCE_DIR}" CACHE PATH "")
set(CONFIG_LV_BUILD_DEMOS OFF CACHE BOOL "")
set(CONFIG_LV_BUILD_EXAMPLES OFF CACHE BOOL "")
set(CONFIG_LV_USE_THORVG_INTERNAL OFF CACHE BOOL "")
add_compile_definitions(LV_KCONFIG_IGNORE)
add_subdirectory("${LVGL_DIR}" lvgl)

set(device "${CMAKE_CURRENT_SOURCE_DIR}/../main")
set(fonts "${CMAKE_CURRENT_SOURCE_DIR}/../art/fonts")
configure_file(atlases.S.in atlases.S @ONLY)
set_source_files_properties("${CMAKE_CURRENT_BINARY_DIR}/atlases.S" PROPERTIES
    OBJECT_DEPENDS "${device}/hoops.atlas;${device}/swims.atlas")

add_executable(SammyGames MACOSX_BUNDLE
    preview.m atlases.S "${device}/sammy_swims.c" "${device}/sammy_hoops.c" "${device}/game_audio_synth.c"
    "${fonts}/game_font_16.c" "${fonts}/game_font_24.c" "${fonts}/game_font_30.c" "${fonts}/swims_title_40.c")
set_target_properties(SammyGames PROPERTIES OUTPUT_NAME "Sammy Games"
    MACOSX_BUNDLE_BUNDLE_NAME "Sammy Games"
    MACOSX_BUNDLE_GUI_IDENTIFIER "local.sammy.game-playtest")
target_include_directories(SammyGames PRIVATE "${device}")
target_compile_options(SammyGames PRIVATE "$<$<COMPILE_LANGUAGE:OBJC>:-fobjc-arc>")
target_link_libraries(SammyGames PRIVATE lvgl::lvgl z "-framework AppKit" "-framework AudioToolbox")
add_custom_command(TARGET SammyGames POST_BUILD
    COMMAND /usr/bin/codesign --force --sign - "$<TARGET_BUNDLE_DIR:SammyGames>"
    VERBATIM)
