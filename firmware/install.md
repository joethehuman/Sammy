# Install and update the Sammy handheld

Run the [offline build and verification](README.md#build-for-your-own-installation) first. These instructions assume the default `build/` directory and the ESP-IDF 5.5.5 Python environment. Use a USB data cable and stable power. Never use the commands below on an unknown model or a board with security features enabled. Stop on a mismatch and use the board vendor’s recovery instructions.

## Before you start

The 1.75C uses external PSRAM for mbedTLS allocations during certificate verification and Talk. When reusing an older local `sdkconfig`, check that `CONFIG_MBEDTLS_EXTERNAL_MEM_ALLOC=y`, `CONFIG_PM_ENABLE=y` and `CONFIG_ESP_WIFI_STA_DISCONNECTED_PM_ENABLE=y` match [sdkconfig.defaults](sdkconfig.defaults). ESP-IDF retains existing settings across builds. For network time, set `CONFIG_LWIP_SNTP_MAX_SERVERS=2` and `CONFIG_LWIP_SNTP_MAXIMUM_STARTUP_DELAY=1000`. For battery sleep, also match the tickless idle, USB connection guard and light sleep callback settings in the same file. Regenerate a stale configuration in a clean build directory.

## USB preflight

The [partition table](partitions.csv) allocates one **8 MiB** factory app at `0x10000`. The table occupies the sector at `0x8000`. Wi-Fi, pairing, volume, brightness and game records live in the 24 KiB NVS partition at `0x9000`. Radio data occupies 4 KiB at `0xf000`. The factory app ends just before `0x810000`. Leave the rest of the 32 MiB flash unallocated.

Activate the ESP-IDF environment, work from `firmware/`, and set `PORT` to the board's USB serial port. Close any serial monitor and enter download mode by holding BOOT while powering on. Release BOOT once USB is connected. Check the board's MAC address and ESP32-S3 revision against your records, confirm 32 MiB of flash, and confirm that secure boot and flash encryption are disabled.

```sh
python -m esptool --chip esp32s3 --port "$PORT" --before no_reset --after no_reset flash_id
python -m esptool --chip esp32s3 --port "$PORT" --before no_reset --after no_reset --no-stub get_security_info
```

## First install on a dedicated development board

The initial flash replaces the bootloader, partition table and app. Use a
new board or one you have deliberately set aside for this installation.
Save a full backup before replacing firmware. Store it outside source control
and shared storage. It may include passwords and device credentials. A backup
belongs to one specific board.

```sh
(
    set -eu
    umask 077
    : "${PORT:?Set PORT to the verified USB serial port}"
    backup=$(mktemp -d "$HOME/sammy-backup.XXXXXXXX")
    echo "Backup location $backup"
    python -m esptool --chip esp32s3 --port "$PORT" --before no_reset --after no_reset \
        read_flash 0x0 0x2000000 "$backup/flash.bin"
    test "$(wc -c < "$backup/flash.bin")" -eq 33554432
    python -m esptool --chip esp32s3 --port "$PORT" --before no_reset --after no_reset \
        verify_flash 0x0 "$backup/flash.bin"
    python -c 'import hashlib, pathlib, sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' \
        "$backup/flash.bin" > "$backup/sha256.txt"
)
```

Check `build/flash_args` against the physical board before writing. The three
images are the bootloader at `0x0`, the table at `0x8000` and `sammy.bin` at
`0x10000`. The flash settings should read DIO, 80 MHz, 32 MB. Existing NVS
data can survive these writes. Do not reuse another household’s storage.

After the backup verifies, confirm the same board is in download mode and
the exported origin is still correct. The next command **writes firmware**.

```sh
python verify_build.py && idf.py -p "$PORT" flash
```

Power-cycle with BOOT released. Compare `python provision-voice.py firmware-info PORT`
to the verified ELF hash and `python provision-voice.py origin PORT` to your
chosen server. Continue with [Wi-Fi and pairing](README.md#family-pairing).

## Routine app-only USB updates

Run the [USB preflight](#usb-preflight) first. Skip the full-chip backup only for an existing board with the same layout and compatible bootloader. Keep the last known-good app binary for rollback. If unavailable, read the verified 8 MiB factory partition from `0x10000` into private storage before writing. An older 1 or 2 MiB app layout requires a separate migration. Stop on any mismatch.

```sh
(
    set -eu
    : "${PORT:?Set PORT to the USB serial port}"
    python verify_build.py
    app=build/sammy.bin
    table=build/partition_table/partition-table.bin
    partition_tool="$IDF_PATH/components/partition_table/gen_esp32part.py"
    scratch=$(mktemp -d)

    sammy_update_usb() {
        python -m esptool --chip esp32s3 --port "$PORT" --baud 921600 \
            --before no_reset --after no_reset "$@"
    }

    sammy_update_usb read_flash 0x8000 0x1000 "$scratch/partition.before.bin"
    python "$partition_tool" "$scratch/partition.before.bin" "$scratch/board.csv"
    python "$partition_tool" "$table" "$scratch/build.csv"
    cmp "$scratch/board.csv" "$scratch/build.csv"
    grep -Fx 'factory,app,factory,0x10000,8M,' "$scratch/board.csv"
    app_bytes=$(wc -c < "$app")
    test "$app_bytes" -gt 0
    test "$app_bytes" -le $((0x800000))

    sammy_update_usb write_flash --flash_mode dio --flash_freq 80m --flash_size 32MB 0x10000 "$app"
    sammy_update_usb read_flash 0x10000 "$app_bytes" "$scratch/app.readback.bin"
    cmp "$app" "$scratch/app.readback.bin"
    sammy_update_usb read_flash 0x8000 0x1000 "$scratch/partition.after.bin"
    cmp "$scratch/partition.before.bin" "$scratch/partition.after.bin"
    printf 'App and partition readbacks verified in %s\n' "$scratch"
)
```

After both comparisons pass, power-cycle with BOOT released. Verify the screen, touch, saved Wi-Fi, profile binding and warm socket. Confirm the installed image with `firmware-info`. Test actual listening, quiet hours, redial and a spoken follow-up separately if you accept the provider costs. To roll back a compatible update, use the retained known-good application with the same layout and readback checks. Leave NVS and bootloader in place.
