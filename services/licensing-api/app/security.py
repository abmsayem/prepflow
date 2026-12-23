"""Admin-token dependency (PRD §6.10.6 hardening is documented in README)."""

from __future__ import annotations

import hmac

from fastapi import Header, HTTPException, status

from .config import get_settings


async def require_admin(x_admin_token: str = Header(default="")) -> None:
    expected = get_settings().admin_token
    if not hmac.compare_digest(x_admin_token, expected):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"error": "unauthorized", "message": "A valid X-Admin-Token header is required."},
        )
