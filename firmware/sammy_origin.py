"""Common validation for the firmware build and USB provisioning utility."""

import ipaddress
import os
import re
import sys

BINDING_PATH = "/api/voice/family"
# VOICE_LINK_MAX_URL in main/voice_link.h includes the saved binding marker.
MAX_URL = 200
ORIGIN = re.compile(r"https://([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?")
LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
INVALID = (
    "Set SAMMY_APP_ORIGIN to your HTTPS origin, e.g. https://sammy.example.org. "
    "Use a lowercase DNS name or IPv4 address and an optional port. "
    "Omit credentials, paths, trailing slash, query and fragment."
)


def checked_origin(value):
    """Accept a canonical HTTPS authority understood by both IDF transports."""
    if not value or len(value) + len(BINDING_PATH) > MAX_URL:
        raise ValueError(INVALID)
    match = ORIGIN.fullmatch(value)
    if not match:
        raise ValueError(INVALID)
    host, port = match.groups()
    if port and int(port) > 65535:
        raise ValueError(INVALID)
    labels = host.split(".")
    if not all(LABEL.fullmatch(label) for label in labels):
        raise ValueError(INVALID)
    # Reject alternate spellings of IP addresses, including abbreviated forms.
    if labels[-1].isdigit() or re.fullmatch(r"0x[0-9a-f]+", labels[-1]):
        try:
            if str(ipaddress.IPv4Address(host)) != host:
                raise ValueError
        except ValueError:
            raise ValueError(INVALID) from None
    return value


def require_origin(expected=None):
    value = checked_origin(os.environ.get("SAMMY_APP_ORIGIN"))
    if expected is not None and expected != value:
        raise ValueError(
            "SAMMY_APP_ORIGIN differs from this build directory. "
            "Use a fresh directory with idf.py -B build-new build."
        )
    return value


if __name__ == "__main__":
    try:
        require_origin(*sys.argv[1:])
    except ValueError as error:
        sys.exit(str(error))
