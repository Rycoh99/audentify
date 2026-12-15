"""Simple per-IP and global sliding-window rate limiter + Deep Search session budgets (RAM only)"""

from __future__ import annotations

import secrets
import threading
import time
from collections import deque
from dataclasses import dataclass


class RateLimiter:
    def __init__(self, max_requests: int = 30, window_seconds: float = 60.0, max_keys: int = 10000) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self.max_keys = max(64, max_keys)
        self._lock = threading.Lock()
        self._hits: dict[str, deque[float]] = {}

    def allow(self, key: str) -> tuple[bool, int]:
        """Return (allowed, retry_after_seconds)"""
        if self.max_requests <= 0:
            return True, 0
        now = time.monotonic()
        cutoff = now - self.window_seconds
        with self._lock:
            q = self._hits.get(key)
            if q is None:
                if len(self._hits) >= self.max_keys:
                    stale = [k for k, dq in self._hits.items() if not dq or dq[-1] <= cutoff]
                    for k in stale:
                        self._hits.pop(k, None)
                    if len(self._hits) >= self.max_keys:
                        oldest_k = min(self._hits, key=lambda k: self._hits[k][-1] if self._hits[k] else 0.0)
                        self._hits.pop(oldest_k, None)
                q = deque()
                self._hits[key] = q
            while q and q[0] <= cutoff:
                q.popleft()
            if len(q) >= self.max_requests:
                retry = max(1, int(self.window_seconds - (now - q[0])) + 1)
                return False, retry
            q.append(now)
            # Occasional cleanup of empty keys
            if len(self._hits) > 1000:
                stale = [k for k, dq in self._hits.items() if not dq or dq[-1] <= cutoff]
                for k in stale:
                    self._hits.pop(k, None)
            return True, 0


@dataclass
class DeepSession:
    token: str
    ip: str
    remaining: int
    max_probes: int
    extended: bool
    expires_at: float


class DeepSessionStore:
    """In-memory per-IP burst session budgets for progressive Deep Search (never logs IPs)."""

    def __init__(
        self,
        base_probes: int = 16,
        extended_probes: int = 8,
        cooldown_seconds: float = 60.0,
        ttl_seconds: float = 180.0,
        max_sessions: int = 512,
        max_cooldowns: int = 10000,
    ) -> None:
        self.base_probes = max(1, base_probes)
        self.extended_probes = max(0, extended_probes)
        self.cooldown_seconds = max(0.0, cooldown_seconds)
        self.ttl_seconds = max(30.0, ttl_seconds)
        self.max_sessions = max_sessions
        self.max_cooldowns = max(64, max_cooldowns)
        self._lock = threading.Lock()
        self._sessions: dict[str, DeepSession] = {}
        self._cooldowns: dict[str, float] = {}

    def _prune_locked(self, now: float) -> int:
        removed = 0
        for tok, sess in list(self._sessions.items()):
            if sess.expires_at <= now:
                self._sessions.pop(tok, None)
                removed += 1
        for ip, until in list(self._cooldowns.items()):
            if until <= now:
                self._cooldowns.pop(ip, None)
        return removed

    def cleanup_expired(self) -> int:
        with self._lock:
            return self._prune_locked(time.monotonic())

    def start(self, ip: str) -> tuple[DeepSession | None, int]:
        """Start a new Deep Search session for ip; returns (session, retry_after_s)."""
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)
            if self.cooldown_seconds > 0:
                until = self._cooldowns.get(ip, 0.0)
                if until > now:
                    return None, max(1, int(until - now) + 1)
                if len(self._cooldowns) >= self.max_cooldowns:
                    oldest_ip = min(self._cooldowns, key=lambda k: self._cooldowns[k])
                    self._cooldowns.pop(oldest_ip, None)
                self._cooldowns[ip] = now + self.cooldown_seconds

            if len(self._sessions) >= self.max_sessions:
                oldest_tok = min(self._sessions, key=lambda t: self._sessions[t].expires_at)
                self._sessions.pop(oldest_tok, None)

            token = secrets.token_urlsafe(24)
            sess = DeepSession(
                token=token,
                ip=ip,
                remaining=self.base_probes,
                max_probes=self.base_probes,
                extended=False,
                expires_at=now + self.ttl_seconds,
            )
            self._sessions[token] = sess
            return sess, 0

    def extend(self, token: str, ip: str) -> tuple[DeepSession | None, str]:
        """Grant one-time Stage 3 bonus probes on an active session belonging to ip."""
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)
            sess = self._sessions.get(token)
            if sess is None or sess.ip != ip or sess.expires_at <= now:
                return None, "deep search session expired — start a new deep search"
            if sess.extended or self.extended_probes <= 0:
                return None, "extended search budget already used for this session"
            sess.extended = True
            sess.remaining += self.extended_probes
            sess.max_probes += self.extended_probes
            sess.expires_at = max(sess.expires_at, now + 120.0)
            return sess, ""

    def consume(self, token: str, ip: str) -> tuple[bool, int, str]:
        """Consume one probe from token; returns (allowed, remaining, error_message)."""
        now = time.monotonic()
        with self._lock:
            sess = self._sessions.get(token)
            if sess is None or sess.ip != ip or sess.expires_at <= now:
                if sess is not None and sess.expires_at <= now:
                    self._sessions.pop(token, None)
                return False, 0, "deep search session expired"
            if sess.remaining <= 0:
                return False, 0, "deep search probe budget exhausted"
            sess.remaining -= 1
            return True, sess.remaining, ""
