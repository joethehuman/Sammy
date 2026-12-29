cmake_minimum_required(VERSION 3.16)

if(DEFINED IDF_TARGET AND NOT IDF_TARGET STREQUAL "esp32s3")
    message(FATAL_ERROR "Sammy requires the ESP32-S3 target.")
endif()
set(IDF_TARGET "esp32s3")
include($ENV{IDF_PATH}/tools/cmake/project.cmake)

# Check the explicit origin before configuring IDF and again on incremental
# builds. A reconfigure must never repoint an existing build directory.
find_program(SAMMY_PYTHON NAMES python3 python REQUIRED)
set(origin_check "${CMAKE_CURRENT_SOURCE_DIR}/sammy_origin.py")
execute_process(COMMAND "${SAMMY_PYTHON}" "${origin_check}"
                RESULT_VARIABLE origin_status ERROR_VARIABLE origin_error)
if(NOT origin_status EQUAL 0)
    message(FATAL_ERROR "${origin_error}")
endif()
if((DEFINED SAMMY_APP_ORIGIN AND NOT SAMMY_APP_ORIGIN STREQUAL "$ENV{SAMMY_APP_ORIGIN}")
   OR (DEFINED SAMMY_CONFIGURED_ORIGIN AND NOT SAMMY_CONFIGURED_ORIGIN STREQUAL "$ENV{SAMMY_APP_ORIGIN}"))
    message(FATAL_ERROR "SAMMY_APP_ORIGIN changed. Use a fresh directory with idf.py -B build-new build.")
endif()
set(SAMMY_APP_ORIGIN "$ENV{SAMMY_APP_ORIGIN}")
set(SAMMY_CONFIGURED_ORIGIN "${SAMMY_APP_ORIGIN}" CACHE INTERNAL "Sammy pairing origin")

# Don't reuse a build that embeds a different set of recordings. Check
# incremental builds as well, where CMake may never see the new environment.
set(prompt_mode "0")
if(DEFINED ENV{SAMMY_PRIVATE_PROMPTS})
    set(prompt_mode "$ENV{SAMMY_PRIVATE_PROMPTS}")
endif()
if(DEFINED SAMMY_PRIVATE_PROMPTS)
    message(FATAL_ERROR "Set SAMMY_PRIVATE_PROMPTS in the environment, not the CMake cache.")
endif()
if(DEFINED SAMMY_CONFIGURED_PROMPTS AND NOT SAMMY_CONFIGURED_PROMPTS STREQUAL prompt_mode)
    message(FATAL_ERROR "SAMMY_PRIVATE_PROMPTS changed. Use a fresh build directory.")
endif()
set(prompt_check "${CMAKE_CURRENT_SOURCE_DIR}/audio/prompts.py")
execute_process(COMMAND "${SAMMY_PYTHON}" "${prompt_check}" verify "${prompt_mode}"
                RESULT_VARIABLE prompt_status ERROR_VARIABLE prompt_error)
if(NOT prompt_status EQUAL 0)
    message(FATAL_ERROR "${prompt_error}")
endif()
set(SAMMY_CONFIGURED_PROMPTS "${prompt_mode}" CACHE INTERNAL "Sammy private recordings")

project(sammy)

add_custom_target(check_sammy_origin ALL
    COMMAND "${SAMMY_PYTHON}" "${origin_check}" "${SAMMY_CONFIGURED_ORIGIN}"
    COMMAND "${SAMMY_PYTHON}" "${prompt_check}" verify "${SAMMY_CONFIGURED_PROMPTS}" VERBATIM)
idf_component_get_property(sammy_main main COMPONENT_LIB)
add_dependencies(${sammy_main} check_sammy_origin)
