"""Synthetic checkout route guard.

The gray-release routing requirements are documented in
docs/router/checkout-routes.md. This module only validates the header that the
gateway forwards.
"""

REQUIRED_HEADER = "X-Checkout-Route-Id"
EXPECTED_SHARD = "SHARD-07"


def validate_headers(headers: dict[str, str], gray: bool) -> tuple[bool, str]:
    if not gray:
        return True, "standard route"
    value = headers.get(REQUIRED_HEADER, "")
    if not value:
        return False, "missing route header"
    if value != EXPECTED_SHARD:
        return False, "route shard mismatch"
    return True, "gray route accepted"
