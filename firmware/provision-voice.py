"""Configure a Sammy 1.75C over its USB data port."""

import argparse
from datetime import datetime, timezone
import getpass
import json
import os
from pathlib import Path
import re
import secrets
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener
import warnings

from sammy_origin import BINDING_PATH, checked_origin


PROTOCOL = b"WAVESHARE_VOICE_V1"
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
USB_STATUSES = ("LOCAL", "CONNECTING", "READY", "PAIR_AGAIN")


class ProvisionError(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def validate_call_check(stats, status, *, require_sustained=True, pcm=False):
    try:
        fields = dict(pair.split("=", 1) for pair in stats.split())
        start, finish = (int(n) for n in fields["gen"].split("/"))
        count = {k: int(fields[k]) for k in (
            "test", "idle", "result", "mic", "peak", "mute", "tx", "rx", "dac", "peer", "sig", "zero")}
        if fields.get("codec") == "ima":
            if int(fields["wire"]) != count["tx"] // 4 + 4 * int(fields["pkts"]):
                raise ValueError("ADPCM byte count")
        long_check = fields.get("v2") == "1"
        if require_sustained and not long_check:
            raise ValueError("Sustained check was not negotiated")
        tone_bytes = 384_000 if long_check else 12_800
        if long_check and not (fields["codec"] == "ima" and fields["down"] == ("pcm" if pcm else "ima") and int(fields["under"]) == 0
                               and int(fields["snapshot"]) == 1
                               and 0 < int(fields["dacgap"]) <= 45 and int(fields["holds"]) == 2
                               and int(fields["cues"]) == 1 and int(fields["cue_samples"]) == 2080
                               and int(fields["rounds"]) == 2 and 25_000 <= int(fields["elapsed"]) <= 55_000
                               and (int(fields["rxwire"]) == tone_bytes if pcm else int(fields["rxwire"]) < tone_bytes // 3) and count["zero"] >= 160_000):
            raise ValueError("Sustained playback failed")
        passed = (status == "READY" and start > 0 and finish == start and fields["end"] == "checked"
                  and count["test"] == count["idle"] == count["result"] == 1
                  and count["rx"] == count["dac"] == tone_bytes
                  and count["mic"] >= count["tx"] >= count["peer"] >= 64_000
                  and count["sig"] >= 16_000 and count["mute"] >= 2 * count["zero"] >= 9_600
                  and count["peer"] == 2 * (count["zero"] + count["sig"])
                  and 0 <= count["peak"] <= 32_768)
    except (KeyError, ValueError):
        passed = False
    if not passed:
        raise ProvisionError("Call audio check failed: " + stats + " status=" + status)


def voice_origin(url):
    if url.endswith(BINDING_PATH):
        try:
            return checked_origin(url[:-len(BINDING_PATH)])
        except ValueError:
            pass
    raise ProvisionError("Supply the HTTPS /api/voice/family URL.")


def board_origin(port):
    try:
        return checked_origin(exchange(port, "origin"))
    except ValueError:
        raise ProvisionError("The board did not report a valid origin. Check its firmware.") from None


def prompt_secret(label):
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            return getpass.getpass(label)
        except getpass.GetPassWarning:
            raise ProvisionError("A private terminal is required to enter credentials.") from None


def load_token(path):
    if path:
        try:
            if os.name == "posix" and path.stat().st_mode & 0o077:
                raise ProvisionError("Restrict the token file to owner access.")
            token = path.read_text().strip()
        except (OSError, UnicodeError):
            raise ProvisionError("Could not read the private token file.") from None
    else:
        token = prompt_secret("Device bearer token: ")
    if not TOKEN.fullmatch(token):
        raise ProvisionError("Invalid device token.")
    return token


def ask_wifi():
    ssid = prompt_secret("2.4 GHz Wi-Fi SSID: ")
    password = prompt_secret("Wi-Fi password: ")
    if (not 1 <= len(ssid.encode()) <= 32 or not 8 <= len(password.encode()) <= 63
            or any("\x00" in value for value in (ssid, password))):
        raise ProvisionError("Unsupported SSID or WPA2 passphrase length or characters.")
    return ssid, password


def exchange(port, action, *values):
    nonce = secrets.token_hex(8).encode()
    prefix = b" ".join((PROTOCOL, nonce)) + b" "
    command = b" ".join((action.encode(), *(value.encode().hex().encode() for value in values)))
    port.write(b"\n" + prefix + command + b"\n")
    deadline = time.monotonic() + 8
    pending = b""
    while time.monotonic() < deadline:
        pending += port.read(min(port.in_waiting or 1, 1024))
        while b"\n" in pending:
            line, pending = pending.split(b"\n", 1)
            if line.startswith(prefix):
                return line[len(prefix):].strip().decode("ascii", errors="replace")
        if len(pending) > 1024:
            pending = b""
    raise ProvisionError("The firmware did not answer. Select its USB data port and close other serial readers.")


def pairing_post(opener, origin, action, body, bearer=None):
    request = Request(f"{origin}/api/pairing/{action}", data=json.dumps(body).encode(),
                      headers={"Content-Type": "application/json"}, method="POST")
    if bearer:
        request.add_header("Authorization", f"Bearer {bearer}")
    try:
        with opener.open(request, timeout=8) as response:
            if response.status == 202:
                return 202, {}
            payload = response.read(2049)
            if len(payload) > 2048:
                raise ProvisionError("Pairing returned an oversized response.")
            result = json.loads(payload)
            if not isinstance(result, dict):
                raise ProvisionError("Pairing returned an invalid response.")
            return response.status, result
    except HTTPError as error:
        error.close()
        return error.code, {}
    except (ValueError, UnicodeError):
        raise ProvisionError("Pairing returned an invalid response.") from None


def pair_device(origin):
    opener = build_opener(NoRedirect())
    try:
        status, start = pairing_post(opener, origin, "start", {})
    except (URLError, TimeoutError):
        raise ProvisionError("Could not reach the HTTPS pairing service.") from None
    if status != 201:
        raise ProvisionError(f"Pairing could not start (HTTP {status}).")
    pairing_id, code, poll_token, expiry = (start.get(key, "") for key in
                                           ("id", "code", "pollToken", "expiresAt"))
    if (not all(isinstance(value, str) for value in (pairing_id, code, poll_token, expiry))
            or not re.fullmatch(r"[0-9a-f-]{36}", pairing_id)
            or not re.fullmatch(r"[0-9]{6}", code) or not TOKEN.fullmatch(poll_token)):
        raise ProvisionError("Pairing returned an invalid code.")
    try:
        expires_at = datetime.fromisoformat(expiry.replace("Z", "+00:00"))
        remaining = (expires_at - datetime.now(timezone.utc)).total_seconds()
    except (ValueError, TypeError):
        raise ProvisionError("Pairing returned an invalid expiration.") from None
    print(f"Open {origin}, choose the profile, and approve pairing code {code}.", flush=True)
    deadline = time.monotonic() + min(remaining, 600)
    while time.monotonic() < deadline:
        time.sleep(2)
        try:
            status, claim = pairing_post(opener, origin, "claim", {"id": pairing_id}, poll_token)
        except (URLError, TimeoutError):
            continue
        if status == 200:
            token = claim.get("token")
            if not isinstance(token, str) or not TOKEN.fullmatch(token):
                raise ProvisionError("Pairing returned an invalid device token.")
            return token
        if status not in (202, 429):
            raise ProvisionError(f"Pairing claim failed (HTTP {status}).")
    raise ProvisionError("Pairing expired. Start again to get a new code.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("origin", "family-pair", "pair", "set", "status", "clear", "wifi-status", "wifi-scan", "wifi-reconnect", "transport", "audio-check", "call-check", "call-check-pcm", "local-check", "firmware-info", "power-status", "call-stats", "end-call"):
        command = commands.add_parser(action)
        command.add_argument("port", help="USB data port, e.g. /dev/cu.usbmodem1101")
        if action == "power-status":
            command.add_argument("--watch", action="store_true", help="Keep USB open and sample every five seconds")
        if action in ("pair", "set"):
            command.add_argument("--saved-wifi", action="store_true", help="Use Wi-Fi configured on the device")
            command.add_argument("url", help="HTTPS /api/voice/family URL")
        if action == "set":
            command.add_argument("--token-file", type=Path, help="Owner-readable file with the device token")
    args = parser.parse_args()
    try:
        import serial
    except ImportError:
        raise ProvisionError("Activate the ESP-IDF Python environment or install pyserial.") from None
    try:
        port = serial.Serial(port=None, baudrate=115200, timeout=0.2, write_timeout=3,
                             exclusive=True if os.name == "posix" else None)
        port.dtr = False
        port.rts = False
        port.port = args.port
        with port:
            if args.action == "origin":
                print(board_origin(port))
                return
            if args.action == "family-pair":
                # USB can reboot the board. Its command task starts before the
                # screen is ready and before the station rejoins its saved Wi-Fi.
                deadline = time.monotonic() + 45
                while time.monotonic() < deadline:
                    try:
                        network = exchange(port, "net")
                    except ProvisionError:
                        continue
                    if network.startswith("ONLINE "):
                        if exchange(port, "family-pair") == "OPEN":
                            break
                        raise ProvisionError("End any current Talk before opening pairing.")
                    time.sleep(1)
                else:
                    raise ProvisionError("Join the board to Wi-Fi before pairing.")
                deadline = time.monotonic() + 340
                last_code = None
                while time.monotonic() < deadline:
                    status = exchange(port, "family-pair-status")
                    if re.fullmatch(r"[0-9]{6}", status):
                        if status != last_code:
                            print(f"Enter {status} in the profile’s Device tab.", flush=True)
                            last_code = status
                    elif status == "PAIRED":
                        print("The board confirmed pairing.")
                        return
                    elif status != "STARTING":
                        raise ProvisionError("Open Settings → Pair again. Check the board for details.")
                    time.sleep(1)
                raise ProvisionError("Pairing expired. Start again.")
            if args.action == "power-status":
                while True:
                    result = exchange(port, "power-status")
                    if result == "INVALID":
                        raise ProvisionError("This firmware does not support power-status.")
                    print(result, flush=True)
                    if not args.watch:
                        return
                    time.sleep(5)
            if args.action in ("call-stats", "end-call"):
                print(exchange(port, args.action))
                return
            if args.action in ("local-check", "firmware-info"):
                if args.action == "local-check":
                    if exchange(port, "local-check") != "STARTED":
                        raise ProvisionError("Local playback could not start. Leave Sammy idle and try again.")
                    print("Local calibration is playing.")
                    return 0
                print(exchange(port, "firmware-info"))
                return 0
            if args.action in ("call-check", "call-check-pcm"):
                deadline = time.monotonic() + 45
                while exchange(port, "status") == "CONNECTING" and time.monotonic() < deadline:
                    time.sleep(.5)
                if exchange(port, args.action) != "STARTED":
                    raise ProvisionError("The check needs a ready, idle paired device.")
                deadline = time.monotonic() + 62
                while time.monotonic() < deadline:
                    stats = exchange(port, "call-stats")
                    if "end=checked " in stats:
                        validate_call_check(stats, exchange(port, "status"), pcm=args.action == "call-check-pcm")
                        print(stats)
                        return
                    if not any("end=" + state + " " in stats for state in ("dialing", "active")):
                        raise ProvisionError("Audio check ended: " + stats)
                    time.sleep(.25)
                raise ProvisionError("Audio check timed out: " + exchange(port,"call-stats"))
            if args.action == "audio-check":
                status = exchange(port, "audio-check")
                if status != "READY":
                    raise ProvisionError("Local audio check: " + (status if status in ("BUSY", "FAILED") else "invalid response"))
                print("Local audio ready.")
                return
            if args.action == "transport":
                mode = exchange(port, "transport")
                if mode not in ("LIVE", "HTTPS", "MUSE"):
                    raise ProvisionError("This firmware could not report its voice transport.")
                print(mode)
                return
            if args.action == "wifi-reconnect":
                if exchange(port, "reconnect") != "OK":
                    raise ProvisionError("The station must be online and phone setup closed.")
                print("Dropped the board’s Wi-Fi link once. Sammy will rejoin its saved network.")
                return
            if args.action == "wifi-scan":
                if exchange(port, "scan") != "OK":
                    raise ProvisionError("Could not request a Wi-Fi scan.")
                print("Scan requested. Use wifi-status for nearby and saved counts.")
                return
            if args.action == "wifi-status":
                status = exchange(port, "net")
                match = re.fullmatch(r"(UNAVAILABLE|OFFLINE|ONLINE|SCANNING) ([0-9]+) ([0-9]+)", status)
                if not match:
                    raise ProvisionError("Unexpected Wi-Fi status.")
                print(f"{match[1]}, {match[2]} nearby, {match[3]} saved")
                return
            if args.action == "status":
                status = exchange(port, "status")
                if status not in USB_STATUSES:
                    raise ProvisionError("Unexpected provisioning status.")
                print(status)
                return
            if args.action == "clear":
                status = exchange(port, "clear")
                if status == "ERROR":
                    raise ProvisionError("Could not clear the voice configuration.")
                if status != "OK":
                    raise ProvisionError("The device rejected the clear request.")
                print("Cleared voice pairing. Open Settings → Pair to use voice.")
                return
            origin = voice_origin(args.url)
            if board_origin(port) != origin:
                raise ProvisionError("This URL differs from the origin built into the board.")
            if exchange(port, "status") not in USB_STATUSES:
                raise ProvisionError("Unexpected provisioning status.")
            wifi = () if args.saved_wifi else ask_wifi()
            token = pair_device(origin) if args.action == "pair" else load_token(args.token_file)
            if exchange(port, "bind" if args.saved_wifi else "set", origin + BINDING_PATH, token, *wifi) != "OK":
                raise ProvisionError("The device rejected the voice settings.")
            print("Pairing accepted. Use status to check the device connection.")
    except (serial.SerialException, OSError):
        raise ProvisionError("USB communication failed. Check the cable, port and other serial readers.") from None


if __name__ == "__main__":
    try:
        main()
    except (ProvisionError, EOFError, KeyboardInterrupt) as error:
        raise SystemExit(str(error) if isinstance(error, ProvisionError) else "Provisioning cancelled.") from None
