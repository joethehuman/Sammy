#!/usr/bin/env python3
"""Summarize Sammy's numeric USB voice measurements from one operator-labeled run."""

import argparse
from contextlib import nullcontext
import json
import re
import sys

DEVICE = ("press_to_first_mic_ms", "last_mic_peak_to_dac_ms", "last_voice_to_mic_ms",
          "live_voice_to_capture_ms", "live_voice_to_mic_ms", "mic_to_uplink_ms",
          "send_to_dac_onset_est_ms", "press_to_codec_mute_ms", "talk_to_live_ready_ms", "commit_to_first_pcm_ms",
          "last_voiced_to_dac_onset_est_ms", "send_to_note_accepted_ms", "release_to_note_dac_ms", "reply_to_dac_write_ms")
TRANSPORT = ("warm_socket_ms", "post_ms", "ack_to_last_pcm_ms", "polls", "reply_bytes")
STAGES = ("upload_ms", "stt_ms", "wake_ms", "delivery_ms", "reasoning_ms",
          "dispatch_ms", "poll_ms", "tts_ms", "tts_first_ms", "synthesis_ms", "recheck_ms", "model_ms", "weather_ms")
COLOR = re.compile(r"\x1b\[[0-9;]*m")
EVENT = re.compile(r"(?:^|: )(voice_stage|voice_timing) ([a-z0-9_= ]+)$", re.ASCII)
FIELD = re.compile(r"([a-z_]+)=([0-9]{1,10})", re.ASCII)


def summarize(values):
    ordered = sorted(values)
    n = len(ordered)
    return {
        "count": n,
        "p50": ordered[(50 * n + 99) // 100 - 1] if n else None,
        "p95": ordered[(95 * n + 99) // 100 - 1] if n else None,
    }


def analyze(lines, group):
    values = {name: [] for name in (*DEVICE, *TRANSPORT, *STAGES)}
    for line in lines:
        event = EVENT.search(COLOR.sub("", line).strip())
        if not event:
            continue
        allowed = STAGES if event[1] == "voice_stage" else DEVICE + TRANSPORT
        for token in event[2].split():
            field = FIELD.fullmatch(token)
            if field and field[1] in allowed:
                values[field[1]].append(int(field[2]))

    return {
        "operator_group": group,
        "acoustic_measurement": "Requires a separate observation at the speaker.",
        "device": {name: summarize(values[name]) for name in DEVICE},
        "transport": {name: summarize(values[name]) for name in TRANSPORT},
        "server_stages": {name: summarize(values[name]) for name in STAGES if values[name]},
    }



BOARD_TRACE = re.compile(
    r"voice_trace call=([a-f0-9-]{36}) event=([a-z_]+) wall_ms=(\d+) elapsed_ms=(\d+) "
    r"buffer_ms=(\d+) peak=(\d+) rms=(\d+) dac_gap_ms=(\d+)$", re.ASCII)
GATEWAY_TRACE = re.compile(r'(\{"source":"device_timeline".*\})$')
GATEWAY_NUMBERS = ("elapsedMs", "contextBytes", "providerMediaMs", "quietMs", "packetMs", "inputMs", "held", "peak", "rms",
                   "characters", "reviewMs", "queuedMs", "sentMs", "socketBytes", "startMs", "endMs")


def call_timeline(serial_lines, gateway_lines, call_id):
    board, gateway = [], []
    for line in serial_lines:
        event = BOARD_TRACE.search(COLOR.sub("", line).strip())
        if event and event[1] == call_id:
            board.append(dict(source="board", event=event[2], **dict(zip(
                ("wallMs", "elapsedMs", "bufferMs", "peak", "rms", "dacGapMs"),
                map(int, event.groups()[2:])))))
    release = next((r for r in board if r["event"] == "button_release"), None)
    if not release or release["wallMs"] < 1_700_000_000_000:
        raise ValueError("No physical release on a synchronized board clock for this call.")
    origin = release["wallMs"] - release["elapsedMs"]
    for line in gateway_lines:
        event = GATEWAY_TRACE.search(line.strip())
        if not event:
            continue
        try:
            data = json.loads(event[1])
        except json.JSONDecodeError:
            continue
        if data.get("callId") != call_id or type(data.get("wallMs")) is not int:
            continue
        item = dict(source="gateway", event=data["event"], wallMs=data["wallMs"])
        item.update({key: data[key] for key in GATEWAY_NUMBERS if type(data.get(key)) in (int, float)})
        if data.get("verdict") in ("allowed", "declined", "unavailable"):
            item["verdict"] = data["verdict"]
        gateway.append(item)
    if not gateway:
        raise ValueError("No gateway events were captured for this call.")
    for event in board:
        event["releaseMs"] = 0 if event["event"] == "button_release" else event["elapsedMs"]
    for event in gateway:
        event["releaseMs"] = event["wallMs"] - origin
    return {
        "callId": call_id,
        "timing": "Board offsets are monotonic. Gateway offsets use the board and gateway wall clocks.",
        "acoustic_measurement": "Use a listener or a synthetic acoustic measurement for first audible words.",
        "events": sorted(board + gateway, key=lambda e: e["releaseMs"]),
    }

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("log", nargs="?", default="-", help="Serial capture file, or - for stdin")
    parser.add_argument("--group", choices=("warm", "after-idle", "after-reboot", "unclassified"),
                        default="unclassified", help="Lifecycle observed by the operator")
    parser.add_argument("--gateway-log", help="Gateway timeline log for a physical call")
    parser.add_argument("--call", help="Call UUID shared by the board and gateway records")
    args = parser.parse_args()
    if bool(args.call) != bool(args.gateway_log):
        parser.error("--gateway-log and --call must be used together")
    try:
        stream = nullcontext(sys.stdin) if args.log == "-" else open(args.log, encoding="utf-8", errors="replace")
        with stream as lines:
            if args.gateway_log:
                with open(args.gateway_log, encoding="utf-8", errors="replace") as gateway:
                    report = call_timeline(lines, gateway, args.call)
            else:
                report = analyze(lines, args.group)
    except OSError:
        parser.exit(2, "Could not read the voice capture.\n")
    except ValueError as error:
        parser.exit(2, f"{error}\n")
    print(json.dumps(report, indent=2))
    if args.call:
        return 0
    return 0 if any(stat["count"] for section in ("device", "transport", "server_stages")
                    for stat in report[section].values()) else 1


if __name__ == "__main__":
    sys.exit(main())
